import { parallelism, transfer } from "./controllers/uploads.js";
import type { UploadInitResT, UploadCompleteResT } from "@filesyncex/protocol";
import { getDevice } from "./device.js";
import { fileFingerprint, digestFile } from "./fingerprint.js";

/** HTTP API 客户端（相对路径，走 Vite 代理或同源静态服务） */

export interface HealthT {
  ok?: boolean;
  name?: string;
  version?: string;
  lanIp?: string;
  /** 全部可用局域网地址（多网卡机器上首个未必可达） */
  lanIps?: string[];
  port?: number;
  /** 服务器下发的上传限制（用于上传前预检） */
  limits?: UploadLimitsT;
}

/** 服务器上传限制（/api/health 的 limits 字段） */
export interface UploadLimitsT {
  /** 直传阈值：≤ 此值走 /api/upload/direct */
  directUpload: number;
  /** 单文件上限（字节；0 = 不限制） */
  maxFileSize: number;
  /** 切片大小下限（字节）：小文件用这个粒度 */
  chunkSizeMin: number;
  /** 切片大小上限（字节）：超大文件最多放大到这里；等于 min 即固定切片 */
  chunkSizeMax: number;
}

/**
 * 服务器不可达时的兜底限制（与服务端默认值一致；权威值来自 /api/health）。
 * 注意：**具体切片大小不在这里** —— 它按文件大小动态取，权威值由 `init` 返回的 `chunkSize` 决定。
 */
export const FALLBACK_LIMITS: UploadLimitsT = {
  directUpload: 8 * 1024 * 1024,
  maxFileSize: 16 * 1024 * 1024 * 1024,
  chunkSizeMin: 1024 * 1024,
  chunkSizeMax: 8 * 1024 * 1024,
};

let healthPromise: Promise<HealthT> | null = null;
let expires = 0;
export function fetchHealth(refresh = false): Promise<HealthT> {
  if (!refresh && healthPromise && Date.now() < expires) return healthPromise;
  expires = Date.now() + 60000;
  const request: Promise<HealthT> = fetch("/api/health", { cache: "no-store" })
    .then(response => {
      if (!response.ok) throw new Error("读取配置失败");
      return response.json() as Promise<HealthT>;
    })
    .catch(() => {
      if (healthPromise === request) healthPromise = null;
      return {};
    });
  healthPromise = request;
  return request;
}

/** 取服务器上传限制（失败回退默认值；界面显示上限与上传前预检都用它） */
export async function fetchLimits(): Promise<UploadLimitsT> {
  const h = await fetchHealth();
  return { ...FALLBACK_LIMITS, ...(h.limits ?? {}) };
}

/** 人类可读体积（与消息卡片的大小格式一致，供设置界面显示上限用） */
export function fmtLimitBytes(n: number): string {
  if (n <= 0) return "∞";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

interface InitUploadInput {
  name: string;
  size: number;
  mime?: string;
  /** 文件特征值（前 1 MiB 的 SHA-256）：服务端据此 + 文件名 + 大小做秒传判定 */
  firstChunkSha256?: string;
  sha256?: string;
  lastModified?: number;
  verifyResume?: boolean;
  canVerifyDigest?: boolean;
  /** 本机预生成的消息 id（服务端沿用，便于客户端认领占位卡） */
  msgId?: string;
  device: import("@filesyncex/protocol").DeviceInfoT;
  uploadId?: string;
  coverKey?: string;
}

export async function apiUploadInit(input: InitUploadInput, signal?: AbortSignal): Promise<UploadInitResT> {
  const r = await fetch("/api/upload/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input), signal,
  });
  if (!r.ok) throw new Error((await r.json()).error ?? "上传初始化失败");
  return (await r.json()) as UploadInitResT;
}

function retryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

export async function apiUploadChunk(uploadId: string, index: number, data: ArrayBuffer | Blob, signal?: AbortSignal): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= CHUNK_MAX_RETRIES; attempt++) {
    try {
      const ctrl = new AbortController();
      signal?.throwIfAborted();
      const abort = () => ctrl.abort();
      signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, CHUNK_TIMEOUT_MS);
      let r: Response;
      try {
        r = await fetch(`/api/upload/chunk/${uploadId}/${index}`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: data,
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }
      if (!r.ok) throw new Error((await r.json()).error ?? `分片 ${index} 上传失败`);
      return;
    } catch (e) {
      signal?.throwIfAborted();
      lastErr = e;
      // 网络抖动/瞬时断连：退避后重试该分片（断点续传兜底，失败再整体中断）
      if (attempt < CHUNK_MAX_RETRIES) {
        await retryDelay(400 * 2 ** (attempt - 1), signal);
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`分片 ${index} 上传失败`);
}

export async function apiUploadComplete(uploadId: string, size = 0, signal?: AbortSignal): Promise<UploadCompleteResT> {
  // 合并、校验和落盘按 16 MiB/s 估算，单次请求保留 1 至 20 分钟的等待窗口。
  const timeout = Math.min(20 * 60_000, Math.max(60_000, size / (16 * 1024 * 1024) * 1000));
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    signal?.throwIfAborted();
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, timeout);
    try {
      const r = await fetch(`/api/upload/complete/${uploadId}`, { method: "POST", signal: ctrl.signal });
      if (!r.ok) throw new Error((await r.json()).error ?? "上传完成失败");
      return (await r.json()) as UploadCompleteResT;
    } catch (e) {
      signal?.throwIfAborted();
      lastErr = e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
    if (attempt < 3) await retryDelay(500 * attempt, signal);
  }
  throw lastErr instanceof Error ? lastErr : new Error("上传完成失败");
}

class DirectUploadError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** 小文件直接上传：一次 POST 整个文件，跳过分片（消除「上传前等待」） */
export async function apiUploadDirect(file: File, device: import("@filesyncex/protocol").DeviceInfoT, coverKey?: string, fingerprint?: string, msgId?: string,
  progress?: (sent: number, total: number) => void, finishing?: () => void, signal?: AbortSignal): Promise<UploadCompleteResT> {
  const q = new URLSearchParams({ name: file.name, mime: file.type || "", device: JSON.stringify(device) });
  if (coverKey) q.set("coverKey", coverKey);
  // 特征值由客户端算好传入（服务端也会从数据里独立算一遍并比对），用于秒传判定
  if (fingerprint) q.set("fp", fingerprint);
  // 消息 id 由本机预生成：直传路径服务端不广播，靠它把 HTTP 响应与占位卡对上
  if (msgId) q.set("msgId", msgId);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload/direct?" + q.toString());
    xhr.timeout = 120000;
    xhr.responseType = "json";
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = event => progress?.(event.loaded, file.size);
    xhr.upload.onload = () => finishing?.();
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.ok) resolve(xhr.response);
      else reject(new DirectUploadError(xhr.status, xhr.response?.error || "HTTP " + xhr.status));
    };
    xhr.onerror = () => reject(new DirectUploadError(0, "网络连接中断"));
    xhr.ontimeout = () => reject(new DirectUploadError(0, "上传超时"));
    xhr.onabort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    const abort = () => xhr.abort();
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort, { once: true });
    xhr.onloadend = () => signal?.removeEventListener("abort", abort);
    xhr.send(file);
  });
}

/** 上传视频封面（jpeg blob）→ 返回 coverKey（随视频上传关联，服务器存为消息封面） */
export async function apiUploadCover(blob: Blob, signal?: AbortSignal): Promise<string> {
  const r = await fetch("/api/upload/cover", {
    method: "POST",
    headers: { "Content-Type": "image/jpeg" },
    body: blob, signal,
  });
  if (!r.ok) throw new Error((await r.json()).error ?? "封面上传失败");
  const d = (await r.json()) as { coverKey: string };
  return d.coverKey;
}

/** 为已存在的消息反向上传视频封面（服务器已有封面时 409 拒绝；失败静默，本地封面已显示） */
export async function apiUploadMsgCover(id: string, blob: Blob): Promise<void> {
  try {
    await fetch(`/api/msg/${encodeURIComponent(id)}/cover`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: blob,
    });
  } catch {
    /* noop */
  }
}

const CHUNK_TIMEOUT_MS = 30_000; // 单个分片请求超时（WiFi 抖动时避免永久挂起）
const CHUNK_MAX_RETRIES = 4; // 单个分片最大重试次数（网络瞬时断连自动恢复）
// 直传阈值不再硬编码：统一由服务器下发（/api/health 的 limits.directUpload），未取到时用 FALLBACK_LIMITS。

async function verify(file: Blob, chunkSize: number, progress: (bytes: number) => void, signal: AbortSignal): ReturnType<typeof digestFile> {
  signal.throwIfAborted();
  let worker: Worker;
  try { worker = new Worker(new URL("./digest.worker.ts", import.meta.url), { type: "module" }); }
  catch { return digestFile(file, chunkSize, progress); }
  try {
    return await new Promise<Awaited<ReturnType<typeof digestFile>>>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      worker.onmessage = ({ data }) => {
        if (typeof data === "number") progress(data);
        else if (data) resolve(data);
        else reject(new Error("文件读取失败"));
      };
      worker.onerror = () => reject(new Error("文件校验失败"));
      worker.postMessage({ file, chunkSize });
    });
  } finally { worker.terminate(); }
}

export async function uploadFile(
  file: File,
  onProgress?: (sent: number, total: number) => void,
  coverKey?: string,
  onPhase?: (phase: "preparing" | "uploading" | "finishing") => void,
  /** 本机预先生成的消息 id：服务端沿用它与广播 id，界面才能把占位卡与真实消息对应起来 */
  msgId?: string,
  onVerify: (bytes: number) => void = () => {},
  signal = new AbortController().signal,
  onSession?: (key: string, id: string) => void
): Promise<UploadCompleteResT> {
  const limits = await fetchLimits();
  signal.throwIfAborted();
  if (limits.maxFileSize > 0 && file.size > limits.maxFileSize) {
    throw new Error(`文件过大：${fmtLimitBytes(file.size)} 超过单文件上限 ${fmtLimitBytes(limits.maxFileSize)}（可在 serverConfig.json 调整 maxFileSize）`);
  }

  onPhase?.("preparing");
  if (file.size <= limits.directUpload) {
    onPhase?.("uploading");
    const device = getDevice();
    let body = file;
    for (let attempt = 0; ; attempt++) {
      try {
        return await transfer(signal, () => apiUploadDirect(body, device, coverKey, undefined, msgId,
          onProgress, () => onPhase?.("finishing"), signal));
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof DirectUploadError)) throw error;
        // 代理的单次请求上限可能比服务器直传阈值更低。
        if (error.status === 413 && file.size > limits.chunkSizeMin) {
          onPhase?.("preparing");
          onProgress?.(0, file.size);
          break;
        }
        // 响应可能在落盘后丢失，仅在可复用消息 ID 时重试一次。
        if (error.status !== 0 || attempt > 0 || !msgId) throw error;
        await retryDelay(500, signal);
        // 部分手机文件提供方无法直接发送文件句柄。仅在失败后对小文件创建内存副本。
        if (file.size <= FALLBACK_LIMITS.directUpload) {
          const bytes = await file.arrayBuffer();
          if (bytes.byteLength !== file.size) throw new DOMException("Incomplete file", "NotReadableError");
          body = new File([bytes], file.name, { type: file.type, lastModified: file.lastModified });
        }
        onPhase?.("uploading");
        onProgress?.(0, file.size);
      }
    }
  }

  const fp = await fileFingerprint(file);
  const cacheKey = ["fsex_upload_v3", file.name, file.size, file.lastModified, fp].join("_");
  let uploadId: string | undefined;
  const legacyKey = ["fsex_upload_v2", file.name, file.size, fp.slice(0, 16)].join("_");
  try { uploadId = localStorage.getItem(cacheKey) ?? localStorage.getItem(legacyKey) ?? undefined; } catch { /* 隐私模式 */ }
  const input: InitUploadInput = {
    name: file.name, size: file.size, mime: file.type || undefined, device: getDevice(),
    firstChunkSha256: fp, msgId, coverKey, uploadId, lastModified: file.lastModified, verifyResume: true, canVerifyDigest: true,
  };
  let previousSize = 0;
  try { previousSize = Number(localStorage.getItem(cacheKey + "_size")) || 0; } catch { /* 隐私模式 */ }
  if (!Number.isSafeInteger(previousSize) || previousSize < 1024) previousSize = 0;
  const verified = uploadId ? await verify(file, previousSize, onVerify, signal) : undefined;
  input.sha256 = verified?.sha256;
  let init = await apiUploadInit(input, signal);
  if (init.needsDigest) {
    input.sha256 = (await verify(file, 0, onVerify, signal)).sha256;
    init = await apiUploadInit(input, signal);
  }
  try { localStorage.removeItem(legacyKey); } catch { /* 隐私模式 */ }
  if (init.existed) {
    try { localStorage.removeItem(cacheKey); localStorage.removeItem(cacheKey + "_size"); } catch { /* 隐私模式 */ }
    return { ok: true, msg: init.msg };
  }
  try { localStorage.setItem(cacheKey, init.uploadId); localStorage.setItem(cacheKey + "_size", String(init.chunkSize)); } catch { /* 隐私模式 */ }
  onSession?.(cacheKey, init.uploadId);
  const done = new Set<number>();
  const { chunkSize } = init;
  let sent = 0;
  if (init.done.length) {
    const hashes = verified && previousSize === chunkSize ? verified.chunks : (await verify(file, chunkSize, onVerify, signal)).chunks;
    for (const index of init.done) {
      if (hashes[index] && hashes[index] === init.chunkHashes?.[index]) {
        done.add(index);
        sent += Math.min(chunkSize, file.size - index * chunkSize);
      }
    }
  }
  onPhase?.("uploading");
  onProgress?.(sent, file.size);
  let next = 0;
  let failure: unknown;
  async function sendParts() {
    while (!failure && next < init.chunkCount) {
      const index = next++;
      if (done.has(index)) continue;
      const part = file.slice(index * chunkSize, (index + 1) * chunkSize);
      try {
        await transfer(signal, () => apiUploadChunk(init.uploadId, index, part, signal));
        sent += part.size;
        onProgress?.(sent, file.size);
      } catch (error) { failure = error; }
    }
  }
  const concurrency = parallelism();
  await Promise.all(Array.from({ length: concurrency }, sendParts));
  signal.throwIfAborted();
  if (failure) throw failure;
  // 分片全部传完 ≠ 上传结束：服务端还要**组装 + 校验**（流式 SHA-256、改名落盘）。
  // 大文件这一步在机械盘上要 1~5 秒，客户端却停在 100% 不动 —— 会让人以为卡死，故单独上报一个阶段。
  onPhase?.("finishing");
  const res = await apiUploadComplete(init.uploadId, file.size, signal);
  try {
    localStorage.removeItem(cacheKey); localStorage.removeItem(cacheKey + "_size");
  } catch {
    /* noop */
  }
  return res;
}
