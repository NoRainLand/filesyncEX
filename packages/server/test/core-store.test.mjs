import { describe, it, before, after, expect } from "./helpers/testkit.mjs";
import path from "node:path";
import fs from "node:fs";
import { SqliteStore, MemoryStore, SyncEngine } from "@filesyncex/core";
import { rootDir, openRawDb } from "./helpers/server.mjs";

const tmp = path.join(rootDir, "_dev", "test-tmp", "core-store");

function msg(id, key) {
  return {
    id,
    kind: "file",
    sender: { deviceId: "d", deviceName: "u", color: "#000", platform: "other" },
    ts: Date.now(),
    file: { name: "a.png", size: 10, mime: "image/png", sha256: "deadbeef", key, url: "/api/file/" + key },
  };
}

describe("SqliteStore 文件引用计数", () => {
  let db;
  let store;
  const key = "abc123_item.png";

  before(async () => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    db = openRawDb(path.join(tmp, "t.db"));
    store = new SqliteStore(db);
    await store.init();
  });

  after(() => {
    db.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const refs = () => db.prepare("SELECT refs FROM files WHERE key = ?").get(key).refs;

  it("createFile 首次返回 true、refs=0；重复返回 false 且不覆盖元数据", async () => {
    const meta = { name: "a.png", size: 10, mime: "image/png", sha256: "deadbeef", key, url: "/api/file/" + key };
    expect(await store.createFile(key, meta)).toBe(true);
    expect(refs()).toBe(0);
    expect(await store.createFile(key, { ...meta, name: "b.png" })).toBe(false);
    expect((await store.getFile(key))?.name).toBe("a.png"); // 保留首份元数据
  });

  it("addFileRef：一条消息引用 refs=1，同一消息重复登记幂等", async () => {
    await store.saveMessage(msg("m1", key));
    await store.addFileRef(key, "m1");
    await store.addFileRef(key, "m1");
    expect(refs()).toBe(1);
  });

  it("同一文件被两条消息引用 → refs=2（修复前卡在 1，删一条就误删物理文件）", async () => {
    await store.saveMessage(msg("m2", key));
    await store.addFileRef(key, "m2");
    expect(refs()).toBe(2);
  });

  it("decrFileRef 返回剩余引用数：删一条 → 1，删最后一条 → 0", async () => {
    expect(await store.decrFileRef(key, "m2")).toBe(1);
    expect(await store.decrFileRef(key, "m1")).toBe(0);
  });

  it("decrFileRef 对未登记过的消息不会把 refs 减成负数", async () => {
    expect(await store.decrFileRef(key, "not-registered")).toBe(0);
  });

  it("启动时按 messages 表重算 refs（旧库自动修复）", async () => {
    const db2 = openRawDb(path.join(tmp, "legacy.db"));
    const store2 = new SqliteStore(db2);
    await store2.init();
    const meta = { name: "a.png", size: 10, mime: "image/png", sha256: "cafe", key: "legacy_key", url: "/api/file/legacy_key" };
    await store2.createFile("legacy_key", meta);
    await store2.saveMessage(msg("L1", "legacy_key"));
    await store2.saveMessage(msg("L2", "legacy_key"));
    db2.prepare("UPDATE files SET refs = 1 WHERE key = ?").run("legacy_key"); // 模拟旧版的错误状态
    db2.close();

    const db3 = openRawDb(path.join(tmp, "legacy.db"));
    const store3 = new SqliteStore(db3); // 构造函数内重算 file_refs / refs
    await store3.init();
    expect(db3.prepare("SELECT refs FROM files WHERE key = ?").get("legacy_key").refs).toBe(2);
    db3.close();
  });
});

describe("MemoryStore 与 SqliteStore 语义一致", () => {
  it("createFile / addFileRef / decrFileRef 行为一致", async () => {
    const store = new MemoryStore();
    await store.init();
    const key = "mem_key";
    const meta = { name: "m.bin", size: 3, mime: "application/octet-stream", key, url: "/api/file/" + key };
    expect(await store.createFile(key, meta)).toBe(true);
    expect(await store.createFile(key, meta)).toBe(false);
    await store.addFileRef(key, "x1");
    await store.addFileRef(key, "x1");
    expect(await store.getFile(key)).toBeTruthy();
    expect(await store.decrFileRef(key, "x1")).toBe(0);
    await store.removeFile(key);
    expect(await store.getFile(key)).toBeUndefined();
  });
});

describe("SyncEngine 消息与附件引用", () => {
  it("trim 裁剪历史不删附件；主动删除消息才释放引用并回收", async () => {
    const store = new MemoryStore();
    await store.init();
    const engine = new SyncEngine(store, { historyLimit: 2 });
    const gcKeys = [];
    engine.events.on("file-gc", ({ key }) => gcKeys.push(key));

    const mk = (id, key, ts) => ({
      id,
      kind: "file",
      sender: { deviceId: "d", deviceName: "u", color: "#000", platform: "other" },
      ts,
      file: { name: "f.bin", size: 1, key, url: "/api/file/" + key },
    });

    for (const [id, key, ts] of [["t1", "k1", 1], ["t2", "k2", 2], ["t3", "k3", 3]]) {
      await store.createFile(key, { name: "f.bin", size: 1, key, url: "/api/file/" + key });
      await engine.addMessage(mk(id, key, ts));
      await store.addFileRef(key, id);
    }
    expect((await engine.listMessages()).map((m) => m.id)).toEqual(["t2", "t3"]); // t1 被裁掉
    expect(gcKeys).toEqual([]); // 裁剪不删附件物理文件
    expect(await store.getFile("k1")).toBeTruthy(); // 文件索引仍在，交由 sweeper 按 TTL 回收

    await engine.removeMessage("t3"); // 主动删除 → 释放引用
    expect(gcKeys).toContain("k3");
  });
});

describe("共享文件与历史记录", () => {
  it("SQLite 缩减历史上限时保留同毫秒内较晚插入的消息，按原顺序通知删除", async () => {
    const store = new SqliteStore(openRawDb(":memory:"));
    try {
      for (const [id, ts] of [["a", 2], ["b", 1], ["c", 2], ["d", 2]]) {
        store.commitMessage({ ...msg(id, "shared"), ts }, 5);
      }
      expect(store.commitMessage({ ...msg("e", "shared"), ts: 3 }, 2)).toEqual(["c", "a", "b"]);
      expect((await store.listMessages()).map(item => item.id)).toEqual(["d", "e"]);
      expect(store.commitMessage({ ...msg("late", "shared"), ts: 1 }, 2)).toEqual(["late"]);
      expect(store.isReferenced("shared")).toBe(true);
    } finally { await store.close(); }
  });

  for (const backend of ["sqlite", "memory"]) {
    it(backend + " 重复删除只释放一次，按时间取最新消息", async () => {
      const store = backend === "sqlite" ? new SqliteStore(openRawDb(":memory:")) : new MemoryStore();
      const engine = new SyncEngine(store);
      try {
        for (const id of ["first", "second"]) {
          const item = msg(id, "shared");
          item.ts = 1;
          item.file.cover = "/api/file/shared_cover.jpg";
          await store.createFile("shared", item.file);
          await store.createFile("shared_cover.jpg", { name: "cover", key: "shared_cover.jpg", size: 2 });
          await engine.addMessage(item);
          await store.addFileRef("shared", id);
          await store.addFileRef("shared_cover.jpg", id);
        }
        const first = await engine.getMessage("first");
        await engine.updateMessage("first", { ...first, file: { ...first.file, name: "updated.png" } });
        expect((await engine.listMessages(1))[0].id).toBe("second");
        await Promise.all([engine.removeMessage("second"), engine.removeMessage("second")]);
        expect(await store.getFile("shared")).toBeTruthy();
        expect(await store.getFile("shared_cover.jpg")).toBeTruthy();
        await engine.removeMessage("first");
        expect(await store.getFile("shared")).toBeUndefined();
        expect(await store.getFile("shared_cover.jpg")).toBeUndefined();
      } finally {
        await engine.close();
      }
    });
  }
});

describe("附件提交和保留策略", () => {
  it("提交失败后回滚消息、文件和引用，保留会话供重试", async () => {
    const db = openRawDb(":memory:");
    const store = new SqliteStore(db);
    const engine = new SyncEngine(store);
    const item = msg("retry", "attachment");
    try {
      await store.createUpload({ uploadId: "u", name: "a.png", size: 10, chunkSize: 10, chunkCount: 1, createdAt: Date.now() });
      await store.addUploadChunk("u", 0);
      db.exec("CREATE TRIGGER fail_commit BEFORE INSERT ON completed_uploads BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
      let failed = false;
      try { await engine.addMessage(item, "u"); } catch { failed = true; }
      expect(failed).toBe(true);
      expect(await store.getMessage(item.id)).toBeUndefined();
      expect(await store.getFile(item.file.key)).toBeUndefined();
      expect(await store.listUploadChunks("u")).toEqual([0]);
      db.exec("DROP TRIGGER fail_commit");
      await engine.addMessage(item, "u");
      expect(store.completedMessage("u").id).toBe(item.id);
      expect(await store.getUpload("u")).toBeUndefined();
      expect(db.prepare("SELECT refs FROM files").get().refs).toBe(1);
    } finally { await engine.close(); }
  });

  for (const backend of ["sqlite", "memory"]) {
    it(backend + " 容量紧张时保护共享文件，释放最后的引用后才允许清理", async () => {
      const store = backend === "sqlite" ? new SqliteStore(openRawDb(":memory:")) : new MemoryStore();
      const engine = new SyncEngine(store, { historyLimit: 1 });
      try {
        await engine.addMessage(msg("m1", "shared"));
        await engine.addMessage(msg("m2", "shared"));
        expect(store.takeOrphans(0, 1, new Set())).toEqual([]);
        await engine.addMessage(msg("m3", "active"));
        expect(store.takeOrphans(0, 1, new Set(["shared"]))).toEqual([]);
        expect(store.takeOrphans(0, 1, new Set())).toEqual(["shared"]);
        expect(await store.getFile("active")).toBeTruthy();
      } finally { await engine.close(); }
    });
  }
});
