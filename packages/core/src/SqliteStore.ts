import type { FileMetaT, MsgDataT } from "@filesyncex/protocol";
import { fileKeys, nameSizeKey, type Store, type UploadSession } from "./Store.js";

type DB = import("better-sqlite3").Database;

/**
 * 最小 SQLite 句柄接口（**鸭子类型**，便于把 SqliteStore 也接到别的 SQLite 驱动上做可行性验证，
 * 例如 bun:sqlite —— 它没有 N-API，Bun compile 场景下不需要任何原生模块）。
 * 只描述 SqliteStore 真正用到的东西：exec / prepare().{run,get,all} / pragma 或 run("PRAGMA …")。
 * 注意：bun:sqlite 没有 better-sqlite3 的 `transaction()`，因此事务相关调用会显式判断（见 withTransaction）。
 */
export interface SqliteLike {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number } | unknown;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  pragma?(stmt: string): unknown;
  run?(sql: string): unknown;
  transaction?<T>(fn: () => T): () => T;
  close?(): void;
}

/** 设置 pragma：better-sqlite3 有 pragma()，bun:sqlite 需要 `db.run("PRAGMA …")` */
function pragma(db: SqliteLike, stmt: string): void {
  if (typeof db.pragma === "function") db.pragma(stmt);
  else db.exec(`PRAGMA ${stmt}`);
}

/** node:sqlite / bun:sqlite 没有 transaction 包装器，显式提交或回滚。 */
function withTransaction<T>(db: SqliteLike, fn: () => T): T {
  if (db.transaction) return db.transaction(fn)();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** uploads 表行（snake_case） */
interface UploadRow {
  upload_id: string;
  extra: string | null;
  name: string;
  size: number;
  mime: string | null;
  sha256: string | null;
  msg_id: string | null;
  chunk_size: number;
  chunk_count: number;
  created_at: number;
  device: string | null;
}

/** uploads 行 → UploadSession（SqliteStore 内共用） */
function rowToSession(r: UploadRow): UploadSession {
  return {
    ...(r.extra ? JSON.parse(r.extra) : {}),
    uploadId: r.upload_id,
    name: r.name,
    size: r.size,
    mime: r.mime ?? undefined,
    sha256: r.sha256 ?? undefined,
    msgId: r.msg_id ?? undefined,
    chunkSize: r.chunk_size,
    chunkCount: r.chunk_count,
    createdAt: r.created_at,
    device: r.device ? (JSON.parse(r.device) as import("@filesyncex/protocol").DeviceInfoT) : undefined,
  };
}

/**
 * SQLite 版 Store。
 * 表：
 *  - messages(id PK, data TEXT json, ts INTEGER)  消息
 *  - uploads(upload_id PK, name, size, mime, sha256, chunk_size, chunk_count, created_at)
 *  - chunks(upload_id, idx, PRIMARY KEY(upload_id, idx))
 *  - files(key PK, data TEXT json, sha256, refs INTEGER)  文件索引（秒传用 sha256；refs=文件被消息引用的次数）
 */
export class SqliteStore implements Store {
  /** 实际数据库句柄（node:sqlite、better-sqlite3 或 bun:sqlite，见 SqliteLike） */
  private db: SqliteLike;

  constructor(db: DB | SqliteLike) {
    this.db = db;
    // 兼容两种运行时：better-sqlite3 的 `db.pragma("journal_mode = WAL")` 与 bun:sqlite 的 `db.run("PRAGMA …")`
    pragma(db, "journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_generation(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      INSERT OR IGNORE INTO sync_generation VALUES (1, lower(hex(randomblob(16))));
      CREATE TABLE IF NOT EXISTS messages(
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS uploads(
        upload_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        mime TEXT,
        sha256 TEXT,
        msg_id TEXT,
        chunk_size INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        device TEXT
      );
      CREATE TABLE IF NOT EXISTS chunks(
        upload_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        PRIMARY KEY(upload_id, idx)
      );
      CREATE TABLE IF NOT EXISTS files(
        key TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        sha256 TEXT,
        name_size TEXT,
        size INTEGER,
        refs INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS file_refs(
        key TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        PRIMARY KEY(key, msg_id)
      );
      CREATE TABLE IF NOT EXISTS removed_messages(id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS completed_uploads(upload_id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_file_refs_msg ON file_refs(msg_id);
      CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);
      CREATE INDEX IF NOT EXISTS idx_files_sha ON files(sha256);
    `);
    // 旧库迁移：补列（早期版本没有 refs / name_size / size —— 后两者用于「文件名+大小」秒传判定）
    for (const ddl of [
      "ALTER TABLE uploads ADD COLUMN extra TEXT",
      "ALTER TABLE chunks ADD COLUMN digest TEXT",
      "ALTER TABLE files ADD COLUMN orphaned INTEGER",
      "ALTER TABLE files ADD COLUMN refs INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE files ADD COLUMN name_size TEXT",
      "ALTER TABLE files ADD COLUMN size INTEGER",
      "CREATE INDEX IF NOT EXISTS idx_files_name_size ON files(name_size)",
      // 客户端预生成的消息 id（上传会话跨重启保留，续传后仍能认领占位卡）
      "ALTER TABLE uploads ADD COLUMN msg_id TEXT",
    ]) {
      try {
        this.db.exec(ddl);
      } catch {
        /* 已存在，忽略 */
      }
    }
    // 秒传索引回填：老库的 files 行没有 name_size（当时用 fingerprint），按 data 里的 name/size 补上，
    // 否则升级后已存在的文件全都无法秒传，用户会把相同文件再传一遍。
    // 分隔符必须是 char(1)（不是 char(0)）：node:sqlite 绑定含 NUL 的字符串会截断，索引列会丢大小。
    this.db.exec(`
      UPDATE files
        SET name_size = json_extract(data, '$.name') || char(1) || COALESCE(json_extract(data, '$.size'), 0) || char(1) || COALESCE(json_extract(data, '$.fp'), ''),
            size = COALESCE(size, json_extract(data, '$.size'))
        WHERE name_size IS NULL;
    `);
    // 重建旧库中遗留的引用，附件和封面都以仍存在的消息为准。
    withTransaction(this.db, () => {
      this.db.exec("DELETE FROM file_refs");
      const insert = this.db.prepare("INSERT OR IGNORE INTO file_refs(key, msg_id) VALUES (?, ?)");
      const rows = this.db.prepare("SELECT data FROM messages WHERE json_extract(data, '$.file') IS NOT NULL").all() as {data: string}[];
      for (const row of rows) {
        const msg = JSON.parse(row.data) as MsgDataT;
        for (const key of fileKeys(msg)) insert.run(key, msg.id);
      }
      this.db.exec("UPDATE files SET refs = (SELECT COUNT(*) FROM file_refs WHERE file_refs.key = files.key)");
      this.db.prepare("UPDATE files SET orphaned = CASE WHEN refs = 0 THEN COALESCE(orphaned, ?) END").run(Date.now());
    });
  }

  private link(key: string, id: string): void {
    this.db.prepare("INSERT OR IGNORE INTO file_refs(key, msg_id) VALUES (?, ?)").run(key, id);
    this.db.prepare("UPDATE files SET refs = (SELECT COUNT(*) FROM file_refs WHERE key = ?), orphaned = NULL WHERE key = ?").run(key, key);
  }

  private register(msg: MsgDataT, cover?: FileMetaT): void {
    for (const meta of [msg.file, cover]) {
      if (meta?.key) this.indexFile(meta.key, meta);
    }
    for (const key of fileKeys(msg)) this.link(key, msg.id);
  }

  commitMessage(msg: MsgDataT, limit: number, uploadId?: string, cover?: FileMetaT): string[] {
    return withTransaction(this.db, () => {
      const data = JSON.stringify(msg);
      this.db.prepare("INSERT INTO messages(id, data, ts) VALUES (?, ?, ?)").run(msg.id, data, msg.ts);
      if (msg.file) this.register(msg, cover);
      if (uploadId) {
        this.db.prepare("INSERT INTO completed_uploads VALUES (?, ?, ?)").run(uploadId, data, Date.now());
        this.clearSession(uploadId);
      }
      // 按超限条数取最旧记录，避免每次插入都用 OFFSET 遍历保留的历史。
      const { total } = this.db.prepare("SELECT COUNT(*) AS total FROM messages").get() as { total: number };
      const overflow = total - Math.max(0, limit);
      if (overflow <= 0) return [];
      const excess = this.db.prepare("SELECT id FROM messages ORDER BY ts, rowid LIMIT ?").all(overflow) as { id: string }[];
      // 批量缩减上限时沿用原先从新到旧的删除通知顺序。
      excess.reverse();
      for (const { id } of excess) this.erase(id, true);
      return excess.map(row => row.id);
    });
  }

  attachCover(msg: MsgDataT, cover: FileMetaT): boolean {
    return withTransaction(this.db, () => {
      const result = this.db.prepare("UPDATE messages SET data = ? WHERE id = ? AND json_extract(data, '$.file.cover') IS NULL")
        .run(JSON.stringify(msg), msg.id) as {changes: number};
      if (!result.changes) return false;
      this.register(msg, cover);
      return true;
    });
  }

  private erase(id: string, retain: boolean): string[] | undefined {
    const removed = this.db.prepare("DELETE FROM messages WHERE id = ?").run(id) as {changes: number};
    if (!removed.changes) return;
    this.db.prepare("INSERT OR REPLACE INTO removed_messages VALUES (?, ?)").run(id, Date.now());
    const refs = this.db.prepare("SELECT key FROM file_refs WHERE msg_id = ?").all(id) as {key: string}[];
    this.db.prepare("DELETE FROM file_refs WHERE msg_id = ?").run(id);
    const unused: string[] = [];
    for (const {key} of refs) {
      this.db.prepare("UPDATE files SET refs = MAX(0, refs - 1) WHERE key = ?").run(key);
      if (retain) {
        this.db.prepare("UPDATE files SET orphaned = ? WHERE key = ? AND refs = 0").run(Date.now(), key);
      } else {
        const result = this.db.prepare("DELETE FROM files WHERE key = ? AND refs = 0").run(key) as {changes: number};
        if (result.changes) unused.push(key);
      }
    }
    return unused;
  }

  deleteMessage(id: string): string[] | undefined {
    return withTransaction(this.db, () => this.erase(id, false));
  }

  wasRemoved(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM removed_messages WHERE id = ?").get(id);
  }

  isReferenced(key: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM file_refs WHERE key = ? LIMIT 1").get(key);
  }

  takeOrphans(before: number, maxBytes: number, protectedKeys: Set<string>): string[] {
    return withTransaction(this.db, () => {
      const rows = this.db.prepare("SELECT key, size, orphaned FROM files WHERE refs = 0 AND orphaned IS NOT NULL ORDER BY orphaned").all() as {key: string; size: number; orphaned: number}[];
      let total = maxBytes ? (this.db.prepare("SELECT SUM(size) AS bytes FROM files").get() as {bytes: number}).bytes : 0;
      const removed: string[] = [];
      for (const row of rows) {
        if (row.orphaned > before && total <= maxBytes) break;
        if (protectedKeys.has(row.key)) continue;
        this.db.prepare("DELETE FROM files WHERE key = ?").run(row.key);
        total -= row.size;
        removed.push(row.key);
      }
      return removed;
    });
  }

  completedMessage(id: string): MsgDataT | undefined {
    const row = this.db.prepare("SELECT data FROM completed_uploads WHERE upload_id = ?").get(id) as {data: string} | undefined;
    return row && JSON.parse(row.data);
  }
  expireCompleted(before: number): void {
    this.db.prepare("DELETE FROM removed_messages WHERE at < ?").run(before);
    this.db.prepare("DELETE FROM completed_uploads WHERE at < ?").run(before);
  }
  private sessionExtra(s: UploadSession): string {
    const { coverKey, firstChunkSha256, lastModified } = s;
    return JSON.stringify({ coverKey, firstChunkSha256, lastModified });
  }
  resumeUpload(s: UploadSession): void {
    this.db.prepare("UPDATE uploads SET extra = ?, sha256 = ?, msg_id = ?, created_at = ? WHERE upload_id = ?")
      .run(this.sessionExtra(s), s.sha256 ?? null, s.msgId ?? null, s.createdAt, s.uploadId);
  }

  async init(): Promise<void> {}

  /** VACUUM INTO 在两种驱动下都会包含 WAL 中已提交的数据。 */
  filename(): string {
    const main = this.db.prepare("PRAGMA database_list").get() as { file: string };
    return main.file;
  }

  snapshot(destination: string): void {
    this.db.prepare("VACUUM INTO ?").run(destination);
  }

  /* ----- 消息 ----- */
  async saveMessage(msg: MsgDataT): Promise<void> {
    this.db
      .prepare("INSERT OR REPLACE INTO messages(id, data, ts) VALUES (?, ?, ?)")
      .run(msg.id, JSON.stringify(msg), msg.ts);
  }
  async listMessages(limit = 500): Promise<MsgDataT[]> {
    const rows = this.db
      .prepare("SELECT data FROM messages ORDER BY ts DESC, rowid DESC LIMIT ?")
      .all(Math.max(0, limit)) as { data: string }[];
    return rows.reverse().map((r) => JSON.parse(r.data) as MsgDataT);
  }
  async getMessage(id: string): Promise<MsgDataT | undefined> { return this.findMessage(id); }
  findMessage(id: string): MsgDataT | undefined {
    const row = this.db.prepare("SELECT data FROM messages WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as MsgDataT) : undefined;
  }
  async updateMessage(id: string, msg: MsgDataT): Promise<void> {
    this.db.prepare("UPDATE messages SET data = ?, ts = ? WHERE id = ?").run(JSON.stringify(msg), msg.ts, id);
  }
  async removeMessage(id: string): Promise<void> {
    this.db.prepare("DELETE FROM messages WHERE id = ?").run(id);
  }
  get generation(): string {
    const row = this.db.prepare("SELECT value FROM sync_generation WHERE id = 1").get() as { value: string };
    return row.value;
  }

  async clearAll(): Promise<void> {
    withTransaction(this.db, () => {
      this.db.exec("UPDATE sync_generation SET value = lower(hex(randomblob(16))); DELETE FROM removed_messages; DELETE FROM completed_uploads; DELETE FROM messages; DELETE FROM files; DELETE FROM file_refs; DELETE FROM uploads; DELETE FROM chunks;");
    });
  }

  /* ----- 上传会话 ----- */
  async createUpload(s: UploadSession): Promise<void> {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO uploads(upload_id,name,size,mime,sha256,msg_id,chunk_size,chunk_count,created_at,device,extra) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
      )
      .run(s.uploadId, s.name, s.size, s.mime ?? null, s.sha256 ?? null, s.msgId ?? null, s.chunkSize, s.chunkCount, s.createdAt, s.device ? JSON.stringify(s.device) : null, this.sessionExtra(s));
  }
  async getUpload(uploadId: string): Promise<UploadSession | undefined> {
    const r = this.db.prepare("SELECT * FROM uploads WHERE upload_id = ?").get(uploadId) as UploadRow | undefined;
    return r ? rowToSession(r) : undefined;
  }
  async listUploads(): Promise<UploadSession[]> {
    const rows = this.db.prepare("SELECT * FROM uploads").all() as UploadRow[];
    return rows.map(rowToSession);
  }
  chunkDigests(uploadId: string): Map<number, string> {
    const rows = this.db.prepare("SELECT idx, digest FROM chunks WHERE upload_id = ? ORDER BY idx").all(uploadId) as {idx: number; digest: string | null}[];
    return new Map(rows.map(row => [row.idx, row.digest ?? ""]));
  }
  async addUploadChunk(uploadId: string, index: number, digest?: string): Promise<void> {
    this.db.prepare("INSERT OR REPLACE INTO chunks(upload_id, idx, digest) VALUES (?, ?, ?)").run(uploadId, index, digest ?? null);
  }
  async listUploadChunks(uploadId: string): Promise<number[]> {
    const rows = this.db.prepare("SELECT idx FROM chunks WHERE upload_id = ?").all(uploadId) as { idx: number }[];
    return rows.map((r) => r.idx).sort((a, b) => a - b);
  }
  async removeUpload(uploadId: string): Promise<void> {
    withTransaction(this.db, () => this.clearSession(uploadId));
  }
  private clearSession(uploadId: string): void {
    this.db.prepare("DELETE FROM chunks WHERE upload_id = ?").run(uploadId);
    this.db.prepare("DELETE FROM uploads WHERE upload_id = ?").run(uploadId);
  }

  /* ----- 文件索引 ----- */

  /** 登记物理文件元数据（不涉及引用计数）；已存在返回 false 且不覆盖首份元数据 */
  async createFile(key: string, meta: FileMetaT): Promise<boolean> {
    return this.indexFile(key, meta);
  }
  private indexFile(key: string, meta: FileMetaT): boolean {
    const result = this.db.prepare("INSERT OR IGNORE INTO files(key, data, sha256, name_size, size, refs) VALUES (?, ?, ?, ?, ?, 0)")
      .run(key, JSON.stringify(meta), meta.sha256 ?? null, nameSizeKey(meta.name, meta.size ?? 0, meta.fp), meta.size ?? null) as {changes: number};
    return !!result.changes;
  }
  async addFileRef(key: string, msgId: string): Promise<void> {
    withTransaction(this.db, () => this.link(key, msgId));
  }
  /** 按「文件名 + 大小 + 特征值」找已有文件（秒传快速判定；无需客户端算完整文件哈希） */
  async getFileByNameSize(name: string, size: number, fp?: string): Promise<FileMetaT | undefined> {
    const r = this.db.prepare("SELECT data FROM files WHERE name_size = ? AND size = ? LIMIT 1").get(nameSizeKey(name, size, fp), size) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as FileMetaT) : undefined;
  }
  async getFileBySha(sha: string): Promise<FileMetaT | undefined> {
    const r = this.db.prepare("SELECT data FROM files WHERE sha256 = ?").get(sha) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as FileMetaT) : undefined;
  }
  async getFile(key: string): Promise<FileMetaT | undefined> {
    const r = this.db.prepare("SELECT data FROM files WHERE key = ?").get(key) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as FileMetaT) : undefined;
  }
  /** 文件引用 -1（并清掉该消息的引用记录）；未登记过该消息时只返回当前值，不会把 refs 减成负数 */
  async decrFileRef(key: string, msgId?: string): Promise<number> {
    return withTransaction(this.db, (): number => {
      const target = msgId ?? (this.db.prepare("SELECT msg_id FROM file_refs WHERE key = ? LIMIT 1").get(key) as { msg_id: string } | undefined)?.msg_id;
      if (!target) return (this.db.prepare("SELECT refs FROM files WHERE key = ?").get(key) as { refs: number } | undefined)?.refs ?? 0;
      const removed = (this.db.prepare("DELETE FROM file_refs WHERE key = ? AND msg_id = ?").run(key, target) as { changes?: number }).changes ?? 0;
      if (removed > 0) this.db.prepare("UPDATE files SET refs = MAX(0, refs - 1) WHERE key = ?").run(key);
      return (this.db.prepare("SELECT refs FROM files WHERE key = ?").get(key) as { refs: number } | undefined)?.refs ?? 0;
    });
  }
  async removeFile(key: string): Promise<void> {
    this.db.prepare("DELETE FROM files WHERE key = ?").run(key);
  }

  async close(): Promise<void> {
    this.db.close?.();
  }
}
