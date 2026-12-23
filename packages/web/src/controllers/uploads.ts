import type { UploadRec } from "../ui/messages.js";

export const parallelism = () => window.innerWidth <= 640 ? 2 : 3;

/** 所有上传共享请求额度，同一个文件的后续分片排到其他等待者之后。 */
let active = 0;
const waiters: (() => void)[] = [];
export async function transfer<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (active >= parallelism()) await new Promise<void>(resolve => waiters.push(resolve));
  else active++;
  try {
    signal.throwIfAborted();
    return await send();
  } finally {
    const next = active <= parallelism() ? waiters.shift() : undefined;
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
  private waiting = new Set<UploadRec>();
  constructor(private run: (rec: UploadRec, signal: AbortSignal) => Promise<void>) {}

  schedule(rec: UploadRec): void {
    if (!rec.file || rec.realId) return;
    rec.fail = rec.paused = false;
    rec.phase = "queued";
    this.waiting.add(rec);
    queueMicrotask(() => this.pump());
  }

  stop(rec: UploadRec): void {
    this.waiting.delete(rec);
    rec.paused = true;
    rec.controller?.abort();
  }

  private pump(): void {
    while (this.running.size < parallelism()) {
      const eligible = [...this.waiting].filter(rec => ![...this.running].some(active =>
        active.name === rec.name && active.size === rec.size && active.file?.lastModified === rec.file?.lastModified));
      const next = eligible.sort((a, b) => a.size - b.size)[0];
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
