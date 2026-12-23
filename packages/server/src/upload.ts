import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { SyncEngine, type Store, type UploadSession } from "@filesyncex/core";
import { type FileMetaT, type MsgDataT, parse, UploadInitReq, UploadInitRes, UploadChunkRes, UploadCompleteRes } from "@filesyncex/protocol";
import { computeChunkPlan, DEFAULT_CHUNK_SIZE_MAX, DEFAULT_CHUNK_SIZE_MIN } from "./config.js";
import { AudioCache } from "./AudioCache.js";

const WAVE_VERSION = 2;

/** 小于该大小（字节）的文件走「直接上传」，跳过分片（小文件分片开销大于收益） */
export const DIRECT_LIMIT = 8 * 1024 * 1024; // 8 MiB
/** 分片会话超过该时长未被 complete 视为废弃（客户端可续传窗口的上限，超过即回收磁盘） */
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24h
/** 未被任何消息引用的封面图超过该时长视为孤儿，清理物理文件 */
const COVER_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 流式 SHA-256，但**只累积前 `limit` 字节**，用于算「文件特征值」。
 *
 * 客户端与服务端都用「文件前 1 MiB 的标准 SHA-256」当特征值：与分片大小无关，
 * 因此直传（整文件一次 POST）与分片（服务端组装）两条路径算出的特征值必然一致，
 * 秒传索引（文件名 + 大小 → 文件）之外还能做一次内容特征校验。
 */
function createPrefixSha256(limit: number, onDigest: (hex: string) => void): { update(b: Buffer): void; done(): void } {
  const h = createHash("sha256");
  let seen = 0;
  let closed = false;
  return {
    update(b: Buffer): void {
      if (closed) return;
      const left = limit - seen;
      if (left <= 0) return;
      if (b.length >= left) {
        h.update(b.subarray(0, left));
        seen = limit;
        onDigest(h.digest("hex"));
        closed = true;
        return;
      }
      h.update(b);
      seen += b.length;
    },
    done(): void {
      if (!closed) {
        onDigest(h.digest("hex"));
        closed = true;
      }
    },
  };
}

/** 特征值参与计算的固定前缀长度（与 web/src/fingerprint.ts 的 FINGERPRINT_BYTES 必须一致） */
export const FINGERPRINT_BYTES = 1024 * 1024;

/** 人类可读体积（用于错误提示，避免用户看到 17179869184 这种裸数字） */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export interface UploadServiceOptions {
  store: Store;
  engine: SyncEngine;
  uploadDir: string;
  /** 分片大小下限/上限（字节）：按文件大小动态取，缺省 1 MiB / 8 MiB */
  chunkSizeMin?: number;
  chunkSizeMax?: number;
  /** 单文件大小上限（字节；0 / undefined = 不限制） */
  maxFileSize?: number;
  /** 直传阈值（字节；≤ 该值走整块直传，默认 8 MiB） */
  directUpload?: number;
  autoCleanup?: boolean;
  maxStorageSize?: number;
  orphanFileRetentionDays?: number;
}

/** 比较两个 sha256 十六进制串（恒定时间，长度不等直接 false） */
function shaEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a.toLowerCase(), "utf8");
  const bb = Buffer.from(b.toLowerCase(), "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * 无设备信息时的兜底发送者。
 *
 * 以前这里直接 `return { msg: undefined }`，结果是**文件照旧落盘却既不建索引也不广播** ——
 * 用脚本 / 无人连接的服务器上传时，文件就成了黑洞（本次做历史波形补算时被这一步挡住才发现）。
 */
const FALLBACK_SENDER: import("@filesyncex/protocol").DeviceInfoT = {
  deviceId: "__server__",
  deviceName: "server",
  color: "#607d8b",
  platform: "other",
};

/**
 * 分片/断点续传上传服务。
 * 分片二进制落盘 data/uploads/<uploadId>/<index>.part；
 * complete 时按序组装为最终文件 → Store.createFile 建索引 + addFileRef 登记引用 → 引擎广播一条文件消息。
 * 磁盘卫生：启动时 + 每 6h 回收废弃分片会话目录与无人引用的孤儿封面图。
 */
export class UploadService {
  private store: Store;
  private engine: SyncEngine;
  readonly audio: AudioCache;
  readonly uploadDir: string;
  exporting = false;
  requests = 0;
  private sweeping = false;
  private backgroundWrites = 0;
  private async writing<T>(operation: () => Promise<T>): Promise<T> {
    this.backgroundWrites++;
    try { return await operation(); }
    finally { this.backgroundWrites--; }
  }
  get busy(): boolean {
    return this.requests > 0 || this.backgroundWrites > 0 || this.exporting || this.sweeping || this.sessions.size > 0 || this.writes.size > 0;
  }
  /** 分片大小上下限（实际切片按文件大小在区间内动态取） */
  chunkSizeMin: number;
  chunkSizeMax: number;
  /** 单文件大小上限（字节；0 = 不限制） */
  maxFileSize: number;
  /** 直传阈值（字节）：≤ 该值走整块直传（跳过哈希/分片） */
  directLimit: number;
  private writes = new Map<string, Map<number, Promise<unknown>>>();
  private sessions = new Map<string, Promise<unknown>>();
  private autoCleanup: boolean;
  private maxStorageSize: number;
  private retentionMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: UploadServiceOptions) {
    this.autoCleanup = opts.autoCleanup ?? false;
    this.maxStorageSize = opts.maxStorageSize ?? 0;
    this.retentionMs = (opts.orphanFileRetentionDays ?? 30) * 86400000;
    this.store = opts.store;
    this.engine = opts.engine;
    this.uploadDir = opts.uploadDir;
    this.audio = new AudioCache(opts.uploadDir);
    this.chunkSizeMin = opts.chunkSizeMin ?? DEFAULT_CHUNK_SIZE_MIN;
    this.chunkSizeMax = opts.chunkSizeMax ?? DEFAULT_CHUNK_SIZE_MAX;
    this.maxFileSize = opts.maxFileSize ?? 0;
    this.directLimit = opts.directUpload ?? DIRECT_LIMIT;
    fs.mkdirSync(this.uploadDir, { recursive: true });
  }

  /** 超出单文件上限时的统一错误文案（客户端会先本地预检，这里是权威兜底） */
  private overLimitError(size: number): string {
    return `文件过大：${fmtBytes(size)} 超过单文件上限 ${fmtBytes(this.maxFileSize)}（可在 serverConfig.json 调整 maxFileSize，0 = 不限制）`;
  }

  /**
   * 供 /api/health 下发的限制信息（客户端启动时据此做上传前预检）。
   * 注意：不再下发单个 `chunkSize` —— 切片大小按文件大小动态取，权威值由 `init` 返回。
   */
  limits(): { directUpload: number; maxFileSize: number; chunkSizeMin: number; chunkSizeMax: number } {
    return { directUpload: this.directLimit, maxFileSize: this.maxFileSize, chunkSizeMin: this.chunkSizeMin, chunkSizeMax: this.chunkSizeMax };
  }

  private sessionDir(uploadId: string): string {
    return path.join(this.uploadDir, uploadId);
  }

  /** 初始化上传：返回分片大小/数量/已完成分片；sha256 命中则秒传 */
  async init(body: unknown): Promise<{ ok: true; res: import("@filesyncex/protocol").UploadInitResT } | { ok: false; error: string }> {
    let req;
    try {
      req = parse(UploadInitReq, body);
    } catch (e) {
      return { ok: false, error: "参数不合法: " + String((e as Error).message) };
    }
    // 单文件上限：在创建会话**之前**拒绝，避免客户端白传分片（客户端也会先本地预检，这里兜底）
    if (this.maxFileSize > 0 && req.size > this.maxFileSize) {
      return { ok: false, error: this.overLimitError(req.size) };
    }
    const { chunkSize, chunkCount } = computeChunkPlan(req.size, this.chunkSizeMin, this.chunkSizeMax);
    const uploadId = randomUUID();
    const plan = { uploadId, chunkSize, chunkCount, done: [], existed: false };
    const digest = req.sha256?.toLowerCase();
    if (req.uploadId) {
      const id = req.uploadId;
      const resumed = await this.serial(id, async () => {
        const previous = this.store.completedMessage(id);
        if (previous?.file?.sha256 && previous.file.sha256 === digest && previous.file.name === req.name
          && previous.file.size === req.size && previous.sender.deviceId === req.device.deviceId
          && await this.store.getMessage(previous.id)) {
          return { ...plan, uploadId: id, existed: true, msg: previous, file: previous.file };
        }
        const prev = await this.store.getUpload(id);
        if (!prev || prev.name !== req.name || prev.size !== req.size) return;
        if (prev.sha256 && prev.sha256 !== digest) return;
        if (prev.firstChunkSha256 && prev.firstChunkSha256 !== req.firstChunkSha256) return;
        if (prev.lastModified !== undefined && prev.lastModified !== req.lastModified) return;
        if (!digest || (!req.verifyResume && !prev.sha256)) return;
        const chunkHashes: Record<string, string> = {};
        const done: number[] = [];
        for (const [index, saved] of this.store.chunkDigests(id)) {
          const part = path.join(this.sessionDir(id), index + ".part");
          const stat = await fs.promises.stat(part).catch(() => undefined);
          if (stat?.size !== this.expectedSize(prev, index)) continue;
          const hash = saved || createHash("sha256").update(await fs.promises.readFile(part)).digest("hex");
          if (!saved) await this.store.addUploadChunk(id, index, hash);
          chunkHashes[index] = hash;
          done.push(index);
        }
        this.store.resumeUpload({ ...prev, sha256: digest, createdAt: Date.now(), msgId: req.msgId ?? prev.msgId,
          coverKey: prev.coverKey ?? req.coverKey, firstChunkSha256: req.firstChunkSha256, lastModified: req.lastModified });
        return { uploadId: id, chunkSize: prev.chunkSize, chunkCount: prev.chunkCount, done, chunkHashes, existed: false };
      });
      if (resumed) return { ok: true, res: resumed };
    }

    const candidate = digest ? await this.store.getFileBySha(digest)
      : await this.store.getFileByNameSize(req.name, req.size, req.firstChunkSha256);
    if (candidate?.key && candidate.size === req.size && candidate.sha256 && this.filePath(candidate.key)) {
      const full = digest ?? (req.size <= FINGERPRINT_BYTES ? req.firstChunkSha256 : undefined);
      if (!full && req.firstChunkSha256 && req.canVerifyDigest) return { ok: true, res: { ...plan, needsDigest: true } };
      if (full && shaEquals(full, candidate.sha256)) {
        const id = this.newMessageId(req.msgId);
        if (fs.statSync(path.join(this.uploadDir, candidate.key), { throwIfNoEntry: false })?.size === req.size) {
          const meta = { ...candidate, name: req.name, mime: req.mime || candidate.mime };
          const coverKey = req.coverKey ?? this.coverFrom(meta);
          const msg = this.fileMessage(req.device, meta, id);
          await this.publish(msg, coverKey);
          return { ok: true, res: { ...plan, existed: true, file: meta, msg } };
        }
      }
    }

    await this.store.createUpload({
      uploadId,
      name: req.name,
      size: req.size,
      mime: req.mime,
      sha256: digest,
      firstChunkSha256: req.firstChunkSha256,
      lastModified: req.lastModified,
      coverKey: req.coverKey,
      msgId: req.msgId,
      chunkSize,
      chunkCount,
      createdAt: Date.now(),
      device: req.device,
    });
    fs.mkdirSync(this.sessionDir(uploadId), { recursive: true });
    const res = UploadInitRes.parse(plan);
    return { ok: true, res };
  }

  /** 独占操作等待当前所有写片，后续写片排到独占操作之后。 */
  private async serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const pending = this.writes.get(id)?.values() ?? [];
    const task = Promise.allSettled([this.sessions.get(id), ...pending]).then(operation);
    this.sessions.set(id, task);
    try { return await task; }
    finally { if (this.sessions.get(id) === task) this.sessions.delete(id); }
  }

  private expectedSize(s: UploadSession, index: number): number {
    return Math.min(s.chunkSize, s.size - index * s.chunkSize);
  }

  async chunk(uploadId: string, index: number, buf: Buffer) {
    const writes = this.writes.get(uploadId) ?? new Map<number, Promise<unknown>>();
    this.writes.set(uploadId, writes);
    const task = Promise.allSettled([this.sessions.get(uploadId), writes.get(index)])
      .then(() => this.writeChunk(uploadId, index, buf));
    writes.set(index, task);
    try { return await task; }
    finally {
      if (writes.get(index) === task) writes.delete(index);
      if (!writes.size) this.writes.delete(uploadId);
    }
  }

  private async writeChunk(uploadId: string, index: number, buf: Buffer): Promise<{ ok: true; res: UploadChunkRes } | { ok: false; error: string }> {
    const s = await this.store.getUpload(uploadId);
    if (!s) return { ok: false, error: "上传会话不存在" };
    if (!Number.isInteger(index) || index < 0 || index >= s.chunkCount) return { ok: false, error: "分片下标越界" };
    const expected = this.expectedSize(s, index);
    if (buf.length !== expected) {
      const reason = buf.length > expected ? "分片过大" : "分片不完整";
      return { ok: false, error: reason + "，预期 " + expected + " 字节，实际 " + buf.length + " 字节" };
    }
    const part = path.join(this.sessionDir(uploadId), index + ".part");
    await fs.promises.mkdir(this.sessionDir(uploadId), { recursive: true });
    await fs.promises.writeFile(part + ".tmp", buf);
    await fs.promises.rename(part + ".tmp", part);
    await this.store.addUploadChunk(uploadId, index, createHash("sha256").update(buf).digest("hex"));
    this.store.resumeUpload({ ...s, createdAt: Date.now() });
    return { ok: true, res: { ok: true, index } };
  }

  /** 组装分片为最终文件并广播文件消息（流式：边读分片边写盘 + 流式 SHA-256，大文件不整块入内存） */
  cancel(uploadId: string, msgId: string): Promise<boolean> {
    return this.serial(uploadId, async () => {
      const session = await this.store.getUpload(uploadId);
      if (!session || session.msgId !== msgId) return false;
      await this.store.removeUpload(uploadId);
      await fs.promises.rm(this.sessionDir(uploadId), { recursive: true, force: true });
      return true;
    });
  }

  complete(uploadId: string) {
    return this.serial(uploadId, () => this.assemble(uploadId));
  }

  private async assemble(uploadId: string): Promise<{ ok: true; res: UploadCompleteRes } | { ok: false; error: string }> {
    const completed = this.store.completedMessage(uploadId);
    if (completed) return { ok: true, res: { ok: true, msg: completed } };
    const s = await this.store.getUpload(uploadId);
    if (!s) return { ok: false, error: "上传会话不存在" };
    const dir = this.sessionDir(uploadId);
    const safeName = (s.name || "unnamed").replace(/[\\\/:*?"<>|]/g, "_");
    const tmpPath = path.join(this.uploadDir, ".tmp-" + uploadId);
    const sha = createHash("sha256");
    // 特征值（前 1 MiB）与整文件摘要一并流式算出：这里本来就要读一遍全部数据，不额外增加 I/O
    let fp: string | undefined;
    const prefix = createPrefixSha256(FINGERPRINT_BYTES, (hex) => { fp = hex; });
    try {
      // 组装阶段先算摘要（final key 需要），故先写临时文件、算完摘要再改名
      const hashes = this.store.chunkDigests(uploadId);
      const out = await fs.promises.open(tmpPath, "w");
      try {
        for (let i = 0; i < s.chunkCount; i++) {
          const part = path.join(dir, i + ".part");
          if (!fs.existsSync(part)) throw new Error("缺少分片 " + i);
          const data = await fs.promises.readFile(part);
          if (data.length !== this.expectedSize(s, i)) throw new Error("分片长度异常 " + i);
          const saved = hashes.get(i);
          if (saved && saved !== createHash("sha256").update(data).digest("hex")) {
            await this.store.addUploadChunk(uploadId, i, "");
            throw new Error("分片内容校验失败 " + i);
          }
          sha.update(data);
          prefix.update(data);
          await out.writeFile(data);
        }
        if ((await out.stat()).size !== s.size) throw new Error("合并文件长度异常");
      } finally {
        await out.close();
      }
      prefix.done();
      const digest = sha.digest("hex");
      if (s.firstChunkSha256 && !shaEquals(s.firstChunkSha256, fp!)) throw new Error("文件前缀校验失败");
      if (s.sha256 && !shaEquals(s.sha256, digest)) {
        fs.rmSync(tmpPath, { force: true });
        return { ok: false, error: `文件校验失败：实际 sha256 与 init 声明不一致（声明 ${s.sha256.slice(0, 12)}… 实际 ${digest.slice(0, 12)}…），请重新上传` };
      }
      if (!(await this.store.getUpload(uploadId))) throw new Error("上传会话已清除");
      const key = digest.slice(0, 12) + "_" + safeName;
      const finalPath = path.join(this.uploadDir, key);
      const meta = {
        name: s.name,
        size: s.size,
        mime: s.mime,
        sha256: digest,
        // 特征值：文件前 1 MiB 的标准 SHA-256（客户端 init 时会带上同值；老会话没有则由上面的 prefix 算出）
        fp,
        key,
        url: "/api/file/" + encodeURIComponent(key),
        cover: undefined as string | undefined,
      };
      const sender = s.device ?? this.engine.self ?? FALLBACK_SENDER;
      const msg = this.fileMessage(sender, meta, this.newMessageId(s.msgId));
      this.install(tmpPath, finalPath, s.size);
      await this.publish(msg, s.coverKey, uploadId);
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(error => console.warn("清理分片失败", error));
      return { ok: true, res: { ok: true, msg } };
    } catch (e) {
      fs.rmSync(tmpPath, { force: true });
      return { ok: false, error: "组装失败: " + String((e as Error).message) };
    }
  }

  /** mime 或扩展名判断是否为音频（与前端 fileKind 的判定保持一致） */
  private isAudio(mime: string | undefined, name: string): boolean {
    if (mime?.startsWith("audio/")) return true;
    const ext = name.split(".").pop()?.toLowerCase();
    return !!ext && ["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"].includes(ext);
  }

  /** 启动后逐条升级旧版波形，单个文件解码失败时继续处理其余录音。 */
  async backfillWaveforms(): Promise<number> {
    let fixed = 0;
    try {
      const msgs = await this.engine.listMessages(10000);
      const audioMsgs = msgs.filter((m) => m.file?.key && this.isAudio(m.file.mime, m.file.name));
      for (const m of audioMsgs) {
        const f = m.file!;
        if (f.peaks?.length && f.waveVersion === WAVE_VERSION) continue;
        try {
          if (await this.fillWaveform(m)) fixed++;
        } catch (error) { console.warn("[wave] 波形补算失败", m.id, error); }
      }
      if (fixed > 0) console.log(`[wave] 已为 ${fixed} 条历史音频补上波形峰值`);
    } catch (e) {
      console.warn("[wave] 历史音频波形补算失败（忽略）:", (e as Error).message);
    }
    return fixed;
  }

  private install(tmp: string, target: string, size: number): void {
    if (fs.statSync(tmp).size !== size) throw new Error("临时文件长度异常");
    if (fs.statSync(target, { throwIfNoEntry: false })?.size === size) fs.unlinkSync(tmp);
    else fs.renameSync(tmp, target);
  }

  private coverFrom(meta: FileMetaT): string | undefined {
    return meta.cover?.split("/").pop();
  }

  private coverMeta(key?: string): FileMetaT | undefined {
    if (!key || !/^[a-f0-9-]+_cover[.]jpg$/i.test(key)) return;
    const file = this.filePath(key);
    if (file) return { name: key, key, size: fs.statSync(file).size, mime: "image/jpeg", url: "/api/file/" + key };
  }

  attachCover(msg: MsgDataT, key: string): boolean {
    const cover = this.coverMeta(key);
    return !!cover && this.engine.attachCover(msg, cover);
  }

  private async publish(msg: MsgDataT, coverKey?: string, uploadId?: string): Promise<void> {
    const file = msg.file!;
    const cover = this.coverMeta(coverKey);
    file.cover = cover?.url;
    await this.engine.addMessage(msg, uploadId, cover);
    if (this.isAudio(file.mime, file.name) && (!file.peaks?.length || file.waveVersion !== WAVE_VERSION)) {
      void this.fillWaveform(msg).catch(error => console.warn("波形补算失败", error));
    }
  }

  private async fillWaveform(msg: MsgDataT): Promise<boolean> {
    const file = msg.file!;
    const abs = this.filePath(file.key!);
    if (!abs) return false;
    const meta = (await this.audio.get(file.key!, abs, false))?.wave;
    if (!meta?.peaks.length) return false;
    const current = await this.engine.getMessage(msg.id);
    if (!current?.file || current.file.key !== file.key) return false;
    await this.engine.updateMessage(msg.id, { ...current, file: { ...current.file, peaks: meta.peaks, dur: meta.dur, waveVersion: WAVE_VERSION } });
    return true;
  }

  /** 保存视频封面图（jpeg），返回 coverKey（文件存 uploadDir/<key>_cover.jpg，/api/file/<key> 可下载） */
  async saveCover(buf: Buffer): Promise<{ ok: true; coverKey: string } | { ok: false; error: string }> {
    if (!buf || buf.length === 0) return { ok: false, error: "空封面数据" };
    const coverKey = randomUUID() + "_cover.jpg";
    await this.writing(() => fs.promises.writeFile(path.join(this.uploadDir, coverKey), buf));
    return { ok: true, coverKey };
  }

  /** 小文件直接上传：整块落盘并广播（前端保证 ≤ 直传阈值，跳过哈希/分片） */
  async direct(name: string, size: number, mime: string | undefined, device: import("@filesyncex/protocol").DeviceInfoT | undefined, data: Buffer, coverKey?: string, fp?: string, msgId?: string): Promise<{ ok: true; res: UploadCompleteRes } | { ok: false; error: string }> {
    if (size > this.directLimit) return { ok: false, error: `文件过大，请用分片上传（直传上限 ${fmtBytes(this.directLimit)}）` };
    if (this.maxFileSize > 0 && size > this.maxFileSize) return { ok: false, error: this.overLimitError(size) };
    if (data.length !== size) return { ok: false, error: `文件大小不符：声明 ${size} 字节，实际 ${data.length} 字节` };
    return this.writing(() => this.finalize(name, size, mime, device, data, coverKey, fp, msgId));
  }

  /**
   * 落盘最终文件 + 建索引 + 广播文件消息（小文件 direct 路径；分片路径由 complete 自行组装）
   * @param fp 客户端声明的特征值（前 1 MiB 的 SHA-256）；服务端会独立重算并比对，不一致以服务端为准
   * @param msgId 客户端预生成的消息 id（可选，冲突时服务端自行生成）
   */
  private async finalize(name: string, size: number, mime: string | undefined, device: import("@filesyncex/protocol").DeviceInfoT | undefined, data: Buffer, coverKey?: string, fp?: string, msgId?: string): Promise<{ ok: true; res: UploadCompleteRes }> {
    const sha = createHash("sha256").update(data).digest("hex");
    // 落盘到 uploads/<sha>_<name>（key 即文件名）
    const safeName = (name || "unnamed").replace(/[\\/:*?"<>|]/g, "_");
    const key = sha.slice(0, 12) + "_" + safeName;
    const finalPath = path.join(this.uploadDir, key);
    // 特征值：文件前 1 MiB 的标准 SHA-256（与分片路径的同名算法一致，两条路径算出的值必然相同）
    let computedFp: string | undefined;
    const prefix = createPrefixSha256(FINGERPRINT_BYTES, (hex) => { computedFp = hex; });
    prefix.update(data);
    prefix.done();

    const meta = {
      name,
      size,
      mime,
      sha256: sha,
      fp: computedFp ?? fp,
      key,
      url: "/api/file/" + encodeURIComponent(key),
      cover: undefined as string | undefined,
    };
    const sender = device ?? this.engine.self ?? FALLBACK_SENDER;
    const tmp = path.join(this.uploadDir, ".tmp-" + randomUUID());
    try {
      await fs.promises.writeFile(tmp, data);
      const previous = msgId && this.store.findMessage(msgId);
      if (previous && previous.sender.deviceId === sender.deviceId && previous.file?.sha256 === sha && previous.file.name === name) {
        return { ok: true, res: { ok: true, msg: previous } };
      }
      const msg = this.fileMessage(sender, meta, this.newMessageId(msgId));
      this.install(tmp, finalPath, size);
      await this.publish(msg, coverKey);
      return { ok: true, res: { ok: true, msg } };
    } finally {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  /**
   * 定下这条文件消息的 id：优先沿用客户端预生成的 id，否则自行生成。
   *
   * 客户端预生成 id 是为了让「WS 广播」与「HTTP 响应」两条路径都能认领同一个上传占位卡
   * （否则同一条消息会被客户端插两次）。但客户端给的 id 不能被无条件信任：
   * 若该 id 在库里已存在，`saveMessage` 会覆盖那条消息 —— 因此冲突时退回自行生成。
   */
  private newMessageId(preferred?: string): string {
    if (preferred) {
      const clash = this.store.findMessage(preferred);
      if (!clash) return preferred;
      console.warn("[upload] 客户端预生成的消息 id 已存在，改用服务端生成的 id:", preferred);
    }
    return randomUUID();
  }

  /** 构造文件类消息（发送者 = 上传者设备；id 由调用方给定并用于引用计数登记） */
  private fileMessage(device: import("@filesyncex/protocol").DeviceInfoT, meta: import("@filesyncex/protocol").FileMetaT, id: string): import("@filesyncex/protocol").MsgDataT {
    return {
      id,
      kind: this.kindOf(meta.mime, meta.name),
      sender: device,
      ts: Date.now(),
      file: meta,
    };
  }

  private kindOf(mime: string | undefined, name: string): "image" | "audio" | "video" | "file" {
    if (mime) {
      if (mime.startsWith("image/")) return "image";
      if (mime.startsWith("audio/")) return "audio";
      if (mime.startsWith("video/")) return "video";
    }
    const ext = name.split(".").pop()?.toLowerCase();
    if (ext && ["jpg", "jpeg", "png", "gif", "webp", "bmp", "svg"].includes(ext)) return "image";
    if (ext && ["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"].includes(ext)) return "audio";
    if (ext && ["mp4", "webm", "mov", "mkv", "avi"].includes(ext)) return "video";
    return "file";
  }

  /** 供下载：返回最终文件绝对路径（key 白名单校验，防路径穿越） */
  filePath(key: string): string | null {
    const target = path.resolve(this.uploadDir, path.basename(key));
    const base = path.resolve(this.uploadDir);
    if (!target.startsWith(base + path.sep)) return null;
    return fs.existsSync(target) ? target : null;
  }

  /** 下载显示名：优先 Store 索引里的原始文件名（meta.name，未清洗原名）；封面等未索引文件回退 key 本身 */
  async displayName(key: string): Promise<string> {
    const meta = await this.store.getFile(key);
    return meta?.name || key;
  }

  private deferredDeletes = new Set<string>();
  async finishExport(): Promise<void> {
    const pending = [...this.deferredDeletes];
    this.deferredDeletes.clear();
    this.exporting = false;
    for (const key of pending) {
      if (!(await this.store.getFile(key)) && !this.store.isReferenced(key)) this.deleteFile(key);
    }
  }

  /** 物理删除文件（引用计数归零时调用）；key 白名单校验 */
  deleteFile(key: string): void {
    this.audio.drop(key);
    if (this.exporting) { this.deferredDeletes.add(key); return; }
    const p = this.filePath(key);
    if (p) {
      try {
        fs.unlinkSync(p);
      } catch (e) {
        console.warn("[upload] 删除文件失败:", (e as Error).message);
      }
    }
  }

  /* ---------------- 磁盘卫生 ---------------- */

  /** 启动时清理一次 + 每 6h 定时清理（引擎关闭时由 close 停止） */
  startSweeper(): void {
    void this.sweep();
    this.sweepTimer = setInterval(() => void this.sweep(), 6 * 60 * 60 * 1000);
    this.sweepTimer.unref?.();
  }

  stopSweeper(): void {
    this.audio.clear();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * 回收磁盘垃圾：
   *  1. 超过 TTL 未完成的分片会话目录（客户端中断后再也不续传的）→ 删目录 + 删会话记录；
   *  2. 无对应会话的孤儿分片目录；
   *  3. 组装中断留下的 .tmp-* 临时文件；
   *  4. 未被任何消息引用的孤儿封面图（超过 TTL）。
   */
  async sweep(now = Date.now()): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const sessions = await this.store.listUploads();
      this.store.expireCompleted(now - SESSION_TTL_MS);
      const protectedKeys = new Set<string>();
      for (const s of sessions) {
        if (s.coverKey) protectedKeys.add(s.coverKey);
        if (now - s.createdAt > SESSION_TTL_MS && !this.sessions.has(s.uploadId) && !this.writes.has(s.uploadId)) {
          await this.serial(s.uploadId, async () => {
            const current = await this.store.getUpload(s.uploadId);
            if (current && now - current.createdAt > SESSION_TTL_MS) await this.store.removeUpload(s.uploadId);
          });
        }
      }
      if (this.autoCleanup) {
        const expired = this.store.takeOrphans(now - this.retentionMs, this.maxStorageSize, protectedKeys);
        for (const key of expired) this.deleteFile(key);
      }
      for (const dir of await fs.promises.readdir(this.uploadDir, { withFileTypes: true })) {
        const full = path.join(this.uploadDir, dir.name);
        if (dir.isDirectory()) {
          if (dir.name.startsWith(".export-") && this.exporting) continue;
          if (!this.sessions.has(dir.name) && !(await this.store.getUpload(dir.name))) {
            await fs.promises.rm(full, { recursive: true, force: true });
          }
          continue;
        }
        if (!dir.isFile()) continue;
        // 组装中断的临时文件
        if (dir.name.startsWith(".tmp-")) {
          if (this.sessions.has(dir.name.slice(5)) || this.audio.owns(full)) continue;
          const st = await fs.promises.stat(full).catch(() => null);
          if (st && now - st.mtimeMs > SESSION_TTL_MS) await fs.promises.rm(full, { force: true });
          continue;
        }
        if (protectedKeys.has(dir.name)) continue;
        // 旧库个别附件只有消息引用，没有文件索引。清理前额外保护这类文件。
        if (this.store.isReferenced(dir.name)) continue;
        const stat = await fs.promises.stat(full).catch(() => null);
        if (stat && now - stat.mtimeMs > COVER_TTL_MS && !(await this.store.getFile(dir.name))) {
          this.deleteFile(dir.name);
        }
      }
    } catch (e) {
      console.warn("[upload] 磁盘清理失败:", (e as Error).message);
    } finally {
      this.sweeping = false;
    }
  }
}
