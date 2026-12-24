import type { UploadRec } from "../ui/messages.js";

export const parallelism = () => window.innerWidth <= 640 ? 2 : 3;

/** 所有上传共享请求额度，同一个文件的后续分片排到其他等待者之后。 */
let active = 0;
const waiters = new Set<() => void>();
export async function transfer<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (active >= parallelism()) {
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        waiters.delete(start);
        reject(signal.reason);
      };
      const start = () => {
        waiters.delete(start);
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      waiters.add(start);
      signal.addEventListener("abort", cancel, { once: true });
    });
  } else active++;
  try {
    signal.throwIfAborted();
    return await send();
  } finally {
    const next = active <= parallelism() ? waiters.values().next().value : undefined;
    if (next) next();
    else active--;
  }
}

const prefix = "fsex_task_";
const expiry = 86400000;
export interface SavedTask {
  generation: string;
  name: string;
  size: number;
  modified: number;
  time: number;
  kind: string;
  msgId: string;
  cacheKey?: string;
  uploadId?: string;
}

export function remember(rec: UploadRec, generation: string): void {
  if (!rec.file || !rec.msgId || !generation || rec.realId) return;
  const task: SavedTask = { generation, name: rec.name, size: rec.size, modified: rec.file.lastModified,
    time: Date.now(), kind: rec.kind, msgId: rec.msgId, cacheKey: rec.cacheKey, uploadId: rec.uploadId };
  try { localStorage.setItem(prefix + rec.msgId, JSON.stringify(task)); } catch { /* 隐私模式 */ }
}

export function forget(task: Pick<UploadRec, "msgId" | "cacheKey" | "uploadId">): void {
  try {
    localStorage.removeItem(prefix + task.msgId);
    if (task.cacheKey && localStorage.getItem(task.cacheKey) === task.uploadId) {
      localStorage.removeItem(task.cacheKey);
      localStorage.removeItem(task.cacheKey + "_size");
    }
  } catch { /* 隐私模式 */ }
}

export function unfinished(generation: string, delivered: Set<string>): SavedTask[] {
  const tasks: SavedTask[] = [];
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      try {
        const task: SavedTask = JSON.parse(localStorage.getItem(key)!);
        if (key !== prefix + task.msgId || !Number.isFinite(task.time)) throw Error();
        if (task.generation !== generation || Date.now() - task.time > expiry || delivered.has(task.msgId)) forget(task);
        else tasks.push(task);
      } catch { localStorage.removeItem(key); }
    }
  } catch { /* 隐私模式 */ }
  return tasks.sort((a, b) => a.time - b.time);
}

export class UploadQueue {
  private running = new Set<UploadRec>();
  private waiting = new Map<UploadRec, number>();
  private pumpScheduled = false;
  constructor(private run: (rec: UploadRec, signal: AbortSignal) => Promise<void>) {}

  schedule(rec: UploadRec): void {
    if (!rec.file || rec.realId) return;
    rec.fail = rec.paused = false;
    rec.phase = "queued";
    if (!this.waiting.has(rec)) this.waiting.set(rec, performance.now());
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  stop(rec: UploadRec): void {
    this.waiting.delete(rec);
    rec.paused = true;
    rec.controller?.abort();
  }

  private pump(): void {
    while (this.running.size < parallelism()) {
      // 短任务优先。等待满一分钟后按入队顺序调度，避免连续的小文件挤占名额。
      const cutoff = performance.now() - 60_000;
      const running = [...this.running];
      let next: UploadRec | undefined;
      for (const [rec, queuedAt] of this.waiting) {
        if (running.some(active => active.name === rec.name && active.size === rec.size &&
            active.file?.lastModified === rec.file?.lastModified)) continue;
        if (queuedAt <= cutoff) {
          next = rec;
          break;
        }
        if (!next || rec.size < next.size) next = rec;
      }
      if (!next) return;
      this.waiting.delete(next);
      this.running.add(next);
      next.controller = new AbortController();
      void this.run(next, next.controller.signal).finally(() => {
        this.running.delete(next);
        next.controller = undefined;
        this.pump();
      });
    }
  }
}
