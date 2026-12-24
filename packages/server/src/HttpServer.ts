import { randomUUID } from "node:crypto";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import type { ServerConfig } from "./config.js";
import type { UploadService } from "./upload.js";
import { SyncEngine } from "@filesyncex/core";
import { lanAddress, lanAddresses } from "./net.js";
import { exportBackup, type Snapshot } from "./zip.js";
import { adminToken, requireAdmin } from "./auth.js";
import { APP_VERSION } from "./version.js";

/** 把请求体规范化为 Buffer；非二进制（如被 express.json 提前解析成对象）返回 null */
function toBuffer(body: unknown): Buffer | null {
  if (Buffer.isBuffer(body)) return body;
  if (body == null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return null;
}
/**
 * HTTP 传输层：
 *  - 静态资源（web/dist，构建后）
 *  - /api/upload/init|chunk|complete（分片/断点续传）
 *  - /api/file/<key>（下载）
 *  - /api/msgs（历史 REST 兜底）、/api/health
 */
export interface SystemOps {
  /** 优雅关闭服务器并退出进程 */
  shutdown: () => Promise<void>;
  /** 重置服务器：清空全部数据并软重启 */
  reset: () => Promise<void>;
}

export function createHttpApp(cfg: ServerConfig, engine: SyncEngine, uploads: UploadService, backupDb?: Snapshot, systemOps?: SystemOps): express.Express {
  const app = express();
  app.use(["/api/upload", "/api/msg", "/api/stream", "/api/peaks", "/api/file"], (_req, res, next) => {
    uploads.requests++;
    res.once("close", () => { uploads.requests--; });
    next();
  });
  app.use(express.json({ limit: "2mb" }));

  // 文件引用计数归零 → 删除物理文件（订阅引擎事件）
  engine.events.on("file-gc", ({ key }) => uploads.deleteFile(key));

  /* 健康检查（返回本机局域网 IP + 实际 HTTP 端口，供前端二维码/地址使用真实地址；端口自动切换时取实际监听端口） */
  app.get("/api/health", (req, res) =>
    res.json({
      ok: true,
      name: "filesyncEX",
      version: APP_VERSION,
      lanIp: lanAddress(),
      /** 全部可用局域网地址（多网卡机器上首个未必可达，前端可提示备用地址） */
      lanIps: lanAddresses(),
      port: req.socket.localPort ?? cfg.httpPort,
      /** 上传限制：客户端启动时据此做**上传前预检**（避免大文件先算完 SHA-256 才被拒） */
      limits: uploads.limits(),
    })
  );

  /* 管理令牌下发：仅前端首屏调用（同源可读；跨站读取被 CORS 拦住，无法携带自定义头）
     配合 requireAdmin 守卫使用，详见 auth.ts */
  app.get("/api/auth", (_req, res) => res.json({ token: adminToken() }));

  /* 消息历史（REST 兜底；首屏主要走 WS welcome） */
  app.get("/api/msgs", async (_req, res) => {
    try {
      res.json(await engine.listMessages());
    } catch (e) {
      res.status(500).json({ error: String((e as Error).message) });
    }
  });

  // Express 4 的异步路由需要显式转交 Promise 拒绝，磁盘写入失败时返回可重试的错误。
  function handle(fn: (req: express.Request, res: express.Response) => Promise<unknown>): express.RequestHandler {
    return (req, res, next) => { void fn(req, res).catch(next); };
  }

  app.delete("/api/upload/:uploadId", handle(async (req, res) => {
    const id = String(req.params.uploadId);
    const msgId = String(req.query.msgId ?? "");
    if (!/^[a-f0-9-]{36}$/i.test(id) || !msgId) return res.sendStatus(400);
    res.sendStatus(await uploads.cancel(id, msgId) ? 204 : 404);
  }));

  /* 上传：初始化 */
  app.post("/api/upload/init", handle(async (req, res) => {
    const r = await uploads.init(req.body);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json(r.res);
  }));

  /* 上传：分片（binary body）。limit 按「分片大小上限 × 2」给足余量（实际切片由 init 下发，可能更小）：
     单片超过约定大小的请求由 uploads.chunk() 给出可读错误（而不是笼统的「请求体过大」） */
  app.post(
    "/api/upload/chunk/:uploadId/:index",
    express.raw({ type: ["application/octet-stream", "application/x-www-form-urlencoded", "*/*"], limit: cfg.chunkSizeMax * 2 }),
    handle(async (req, res) => {
      const uploadId = String(req.params.uploadId);
      const index = Number(req.params.index);
      const buf = toBuffer(req.body);
      if (!buf) return res.status(400).json({ error: "请求体必须是二进制" });
      const r = await uploads.chunk(uploadId, index, buf);
      if (!r.ok) return res.status(400).json({ error: r.error });
      res.json(r.res);
    })
  );

  /* 上传：完成（组装+广播） */
  app.post("/api/upload/complete/:uploadId", handle(async (req, res) => {
    const r = await uploads.complete(String(req.params.uploadId));
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json(r.res);
  }));

  /* 上传：视频封面（body 为 jpeg；返回 coverKey，随视频上传 init/direct 关联到消息） */
  app.post(
    "/api/upload/cover",
    express.raw({ type: ["image/jpeg", "application/octet-stream", "*/*"], limit: "4mb" }),
    handle(async (req, res) => {
      const buf = toBuffer(req.body);
      if (!buf) return res.status(400).json({ error: "请求体必须是二进制" });
      const r = await uploads.saveCover(buf);
      if (!r.ok) return res.status(400).json({ error: r.error });
      res.json({ coverKey: r.coverKey });
    })
  );

  /* 为已存在的视频消息补充封面（前端 canvas 取帧反向上传；已有封面则 409 拒绝，不覆盖） */
  app.post(
    "/api/msg/:id/cover",
    express.raw({ type: ["image/jpeg", "application/octet-stream", "*/*"], limit: "4mb" }),
    handle(async (req, res) => {
      const id = String(req.params.id);
      const buf = toBuffer(req.body);
      if (!buf) return res.status(400).json({ error: "请求体必须是二进制" });
      const msg = await engine.getMessage(id);
      if (!msg) return res.status(404).json({ error: "消息不存在" });
      // 防覆盖：已有封面不允许覆盖
      if (!msg.file) return res.status(400).json({ error: "消息没有附件" });
      if (msg.file.cover) return res.status(409).json({ error: "封面已存在，不覆盖" });
      const r = await uploads.saveCover(buf);
      if (!r.ok) return res.status(400).json({ error: r.error });
      const cover = "/api/file/" + encodeURIComponent(r.coverKey);
      const updated: import("@filesyncex/protocol").MsgDataT = { ...msg, file: { ...msg.file!, cover } };
      if (!uploads.attachCover(updated, r.coverKey)) {
        uploads.deleteFile(r.coverKey);
        return res.status(409).json({ error: "消息已删除或已有封面" });
      }
      res.json({ cover, msg: updated });
    })
  );

  /* 上传：小文件直接上传（body 为整个文件，query 携带 name/mime/device；≤ DIRECT_LIMIT 跳过哈希/分片）。
     limit 由直传阈值派生（原来写死 64mb，比真正的直传上限大 8 倍，容易误导排查） */
  app.post(
    "/api/upload/direct",
    express.raw({ type: ["application/octet-stream", "*/*"], limit: uploads.limits().directUpload + 1024 * 1024 }),
    handle(async (req, res) => {
      const buf = toBuffer(req.body);
      if (!buf) return res.status(400).json({ error: "请求体必须是二进制" });
      let device: import("@filesyncex/protocol").DeviceInfoT | undefined;
      try {
        device = JSON.parse(String(req.query.device ?? "null"));
      } catch {
        device = undefined;
      }
      const coverKey = String(req.query.coverKey || "") || undefined;
      // fp：客户端算的文件特征值（前 1 MiB 的 SHA-256）。服务端会独立重算，此处仅作声明记录
      const fp = String(req.query.fp || "") || undefined;
      // msgId：客户端预生成的消息 id（直传路径服务端不广播，靠它把响应与占位卡对上）
      const msgId = String(req.query.msgId || "") || undefined;
      const r = await uploads.direct(String(req.query.name ?? ""), buf.length, String(req.query.mime || "") || undefined, device, buf, coverKey, fp, msgId);
      if (!r.ok) return res.status(400).json({ error: r.error });
      res.json(r.res);
    })
  );

  /* 下载（文件名用原始名，避免 Windows/Mac/iOS 下载到 xxx-原名 的存储 key） */
  app.get("/api/file/:key", async (req, res) => {
    const key = String(req.params.key);
    const p = uploads.filePath(key);
    if (!p) return res.status(404).json({ error: "文件不存在" });
    const name = await uploads.displayName(key);
    res.download(p, name);
  });

  /* ---------- 系统能力（NiarApp 接口的后端） ---------- */

  /** 是否 pkg 打包运行（pkg 注入全局 process.pkg）；开发模式为 false */
  const isPackaged = (): boolean => !!((process as unknown as { pkg?: unknown }).pkg);

  /** 解析 reg 命令错误：Windows 中文系统 stderr 为 GBK 编码，需转 UTF-8 否则日志乱码（TextDecoder gbk 由 Node ICU 内置，零依赖） */
  const regErrorText = (e: unknown): string => {
    const err = e as { stderr?: Buffer | string; message?: string };
    const raw = err.stderr ?? err.message ?? "";
    try {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
      return new TextDecoder("gbk").decode(buf).trim() || "未知错误";
    } catch {
      return String(raw);
    }
  };

  /* 以下 /api/sys/*、/api/data/export、/api/app/download 均为**本机管理能力**（关机/清库/改自启/导出全部数据/下载本体），
     统一挂 requireAdmin 守卫（令牌 + 来源校验），防止局域网内任意页面跨站触发。 */

  /** 注册表操作当前 exe 开机自启（HKCU Run 键，无需管理员）：body.action 1=开启 0=取消；仅打包模式 + Windows 可用 */
  app.post("/api/sys/autostart", requireAdmin, (req, res) => {
    if (!isPackaged()) return res.status(400).json({ error: "开发模式无法操作开机自启（需先打包为 exe）" });
    if (process.platform !== "win32") return res.status(501).json({ error: "当前平台不支持注册表开机自启（仅 Windows）" });
    const action = Number((req.body as { action?: number } | undefined)?.action ?? 1);
    const exe = process.execPath;
    const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    try {
      if (action === 1) {
        execFileSync("reg", ["add", RUN_KEY, "/v", "filesyncEX", "/t", "REG_SZ", "/d", exe, "/f"], { stdio: "pipe" });
        console.log(`[sys] 开启开机自启：${exe}（来自 ${req.ip}）`);
        res.json({ ok: true, enabled: true, exe });
      } else {
        execFileSync("reg", ["delete", RUN_KEY, "/v", "filesyncEX", "/f"], { stdio: "pipe" });
        console.log(`[sys] 取消开机自启：${exe}（来自 ${req.ip}）`);
        res.json({ ok: true, enabled: false, exe });
      }
    } catch (e) {
      const msg = regErrorText(e);
      console.warn(`[sys] 开机自启操作失败（${action === 1 ? "开启" : "取消"}）: ${msg}`);
      res.status(500).json({ error: "操作开机自启失败: " + msg });
    }
  });

  /** 查询当前 exe 开机自启状态（读取 HKCU Run 键）。用 spawnSync：reg 失败（非 0 退出）不抛异常，避免 GBK stderr 进入任何日志；仅 Windows */
  app.get("/api/sys/autostart", requireAdmin, (_req, res) => {
    if (!isPackaged()) return res.status(400).json({ error: "开发模式无开机自启状态（需先打包为 exe）" });
    if (process.platform !== "win32") return res.status(501).json({ error: "当前平台不支持注册表开机自启（仅 Windows）" });
    const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    let enabled = false;
    try {
      const r = spawnSync("reg", ["query", RUN_KEY, "/v", "filesyncEX"], { encoding: "buffer" });
      if (r.status === 0 && r.stdout) {
        const out = r.stdout.toString("utf8");
        const m = /filesyncEX\s+REG_SZ\s+(.+)/.exec(out);
        const value = m?.[1]?.trim().replace(/^"|"$/g, "");
        enabled = !!value && value === process.execPath; // 值必须是当前 exe 才视为已开启
      }
    } catch {
      enabled = false; // 读取异常 → 未开启
    }
    res.json({ ok: true, enabled, exe: process.execPath });
  });

  /** 关闭服务器（优雅关闭并退出进程） */
  app.post("/api/sys/shutdown", requireAdmin, (req, res) => {
    console.log(`[sys] 关闭服务器（来自 ${req.ip}）`);
    res.json({ ok: true });
    setTimeout(() => { void systemOps?.shutdown(); }, 300); // 先回响应再关闭
  });

  app.post("/api/sys/reset", requireAdmin, async (_req, res) => {
    if (!systemOps || uploads.busy) return res.status(409).json({ error: "正在传输或备份，请稍后重试" });
    try {
      await systemOps.reset();
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  // 一次性下载凭据只经已鉴权的请求签发，原生下载用 POST 正文，避免管理令牌出现在 URL 中。
  type ExportJob = {
    phase: "waiting" | "snapshot" | "files" | "download" | "done" | "failed" | "cancelled";
    done: number;
    total: number;
    bytes: number;
    name: string;
    ticket?: string;
    response?: express.Response;
    error?: string;
  };
  const exportJobs = new Map<string, ExportJob>();
  app.post("/api/data/export/start", requireAdmin, (_req, res) => {
    if (uploads.exporting || exportJobs.size >= 32) return res.sendStatus(409);
    const id = randomUUID();
    const ticket = randomUUID();
    const name = "filesyncEX-backup-" + new Date().toISOString().replace(/[:.]/g, "-") + ".zip";
    exportJobs.set(id, { phase: "waiting", done: 0, total: 0, bytes: 0, ticket, name });
    setTimeout(() => { if (exportJobs.get(id)?.phase === "waiting") exportJobs.delete(id); }, 60000).unref();
    res.set("Cache-Control", "no-store").json({ id, ticket, name });
  });
  app.get("/api/data/export/status/:id", requireAdmin, (req, res) => {
    const job = exportJobs.get(String(req.params.id));
    if (!job) return res.sendStatus(404);
    const { phase, done, total, bytes, error } = job;
    res.set("Cache-Control", "no-store").json({ phase, done, total, bytes, error });
  });
  app.delete("/api/data/export/:id", requireAdmin, (req, res) => {
    const id = String(req.params.id);
    const job = exportJobs.get(id);
    if (job?.phase === "waiting") exportJobs.delete(id);
    if (job?.response) {
      job.phase = "cancelled";
      job.response.destroy();
    }
    res.sendStatus(204);
  });

  async function sendExport(res: express.Response, id?: string, job?: ExportJob) {
    if (uploads.exporting) {
      if (id) exportJobs.delete(id);
      return res.status(409).json({ error: "正在备份" });
    }
    uploads.exporting = true;
    if (job) {
      job.phase = "snapshot";
      job.response = res;
    }
    try {
      if (!backupDb && cfg.store === "sqlite") throw new Error("SQLite 快照不可用");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      res.attachment(job?.name ?? "filesyncEX-backup-" + stamp + ".zip");
      await exportBackup(res, uploads.uploadDir, engine, backupDb, (done, total, bytes) => {
        if (!job) return;
        job.phase = done === total ? "download" : "files";
        job.done = done;
        job.total = total;
        job.bytes = bytes;
      });
      if (job) job.phase = "done";
    } catch (error) {
      if (job && job.phase !== "cancelled") {
        job.phase = "failed";
        job.error = String(error);
      }
      if (res.headersSent || res.destroyed) res.destroy();
      else {
        res.removeHeader("Content-Disposition");
        res.status(500).type("json").json({ error: "导出失败：" + String(error) });
      }
    } finally {
      if (job && id) {
        delete job.response;
        setTimeout(() => exportJobs.delete(id), 60000).unref();
      }
      await uploads.finishExport();
    }
  }
  app.get("/api/data/export", requireAdmin, handle(async (_req, res) => sendExport(res)));
  app.post("/api/data/export/download", express.urlencoded({ extended: false, limit: "1kb" }), handle(async (req, res) => {
    const id = String(req.body?.id);
    const job = exportJobs.get(id);
    if (!job?.ticket || job.ticket !== req.body?.ticket || job.phase !== "waiting") return res.sendStatus(403);
    delete job.ticket;
    return sendExport(res, id, job);
  }));

  /** 下载服务器本体（当前运行的 exe）；开发模式返回失败 */
  app.get("/api/app/download", requireAdmin, (req, res) => {
    if (!isPackaged()) return res.status(400).json({ error: "开发模式没有打包产物（当前由 node 运行）" });
    const exe = process.execPath;
    if (!fs.existsSync(exe)) return res.status(404).json({ error: "打包产物不存在" });
    console.log(`[sys] 下载服务器本体：${path.basename(exe)}（来自 ${req.ip}）`);
    res.download(exe, path.basename(exe));
  });

  /* 音频转码流：任意受支持格式 → 16-bit PCM WAV 流（浏览器原生可播，统一播放源）。
     支持 Range 请求（audio 拖动 seek 需要）；解码结果缓存，只解码一次。 */
  app.get("/api/stream/:key", async (req, res) => {
    const key = String(req.params.key);
    const file = uploads.filePath(key);
    if (!file) return res.status(404).json({ error: "文件不存在" });
    const request = new AbortController();
    res.once("close", () => request.abort());
    const audio = await uploads.audio.get(key, file, true, request.signal).catch(() => undefined);
    if (request.signal.aborted) return;
    if (audio?.path) {
      uploads.audio.hold(audio.path, request.signal);
      res.type("audio/wav");
      return res.sendFile(audio.path, { dotfiles: "allow" });
    }
    const wav = audio?.wav;
    if (!wav) return res.status(415).json({ error: "音频解码失败" });
    const total = wav.length;
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Accept-Ranges", "bytes");
    const range = req.headers.range;
    if (range) {
      const ranges = req.range(total);
      if (Array.isArray(ranges) && ranges.type === "bytes" && ranges.length === 1) {
        const { start, end } = ranges[0]!;
        res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + total);
        return res.status(206).send(wav.subarray(start, end + 1));
      }
      res.status(416);
      res.setHeader("Content-Range", `bytes */${total}`);
      return res.end();
    }
    res.setHeader("Content-Length", total);
    res.send(wav);
  });

  /* 音频波形峰值：给「上传时没算出峰值」的老消息补一次（并在算完后写回元数据，此后走广播/元数据即可）。
     正常情况下上传流程已经算好并写进 file.peaks，这个接口只是兜底。 */
  app.get("/api/peaks/:key", async (req, res) => {
    const key = String(req.params.key);
    const file = uploads.filePath(key);
    if (!file) return res.status(404).json({ error: "文件不存在" });
    const request = new AbortController();
    res.once("close", () => request.abort());
    const audio = await uploads.audio.get(key, file, false, request.signal).catch(() => undefined);
    if (request.signal.aborted) return;
    if (!audio) return res.status(415).json({ error: "音频解码失败" });
    res.json(audio.wave);
  });

  /* 静态资源：构建后的前端（pkg 打包时目录由 shell 注入） */
  const webDir = cfg.webDir;
  if (fs.existsSync(path.join(webDir, "index.html"))) {
    // 缓存策略：Vite 带 hash 的构建资产（/assets/*）内容寻址 → 永久缓存（immutable）；
    // 入口 index.html 与 favicon/字体等不带 hash → no-cache 每次重新校验，避免陈旧入口引用旧 hash 资源
    app.use(express.static(webDir, {
      setHeaders: (res, filePath) => {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    }));
    app.get("*", (_req, res) => res.setHeader("Cache-Control", "no-cache").sendFile(path.join(webDir, "index.html")));
  } else {
    app.get("/", (_req, res) => res.type("text/plain; charset=utf-8").send("filesyncEX 服务运行中（前端未构建，请先构建 packages/web）"));
  }

  /* 全局错误兜底：express.json / express.raw 的 body 解析失败（畸形 JSON、超过 limit）会带 4xx status 走到这里，
     统一返回 JSON 而不是 Express 默认 HTML 错误页（含栈与源码路径）。必须放在所有路由之后。 */
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const e = err as { status?: number; statusCode?: number; type?: string; message?: string };
    const status = e?.status ?? e?.statusCode ?? 500;
    const msg = e?.type === "entity.too.large" ? "请求体过大" : e?.type === "entity.parse.failed" ? "请求体不是合法 JSON" : String(e?.message ?? err);
    if (status >= 500) console.warn("[http] 未处理错误:", msg);
    if (!res.headersSent) res.status(status).json({ error: msg });
    else res.destroy();
  });

  return app;
}
