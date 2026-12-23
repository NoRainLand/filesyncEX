import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { background } from "./worker.js";
import type { computePeaks, Decoded } from "./wave.js";
import { toWavBuffer, wavBlocks } from "./wavOutput.js";

const MAX_BYTES = 128 * 1024 * 1024;
type Wave = ReturnType<typeof computePeaks>;
type Audio = { wave: Wave; wav?: Buffer; path?: string };
type Job = { controller: AbortController; listeners: number; stream: boolean; result: Promise<Audio | undefined> };

/** 每个服务实例独立管理。串行解码，波形和同时到达的播放请求共享任务。 */
export class AudioCache {
  private entries = new Map<string, Audio>();
  private jobs = new Map<string, Job>();
  private tail = Promise.resolve();
  private bytes = 0;

  constructor(private directory: string) {}

  drop(key: string): void {
    this.jobs.get(key)?.controller.abort();
    this.jobs.delete(key);
    const old = this.entries.get(key);
    this.bytes -= old?.wav?.length ?? 0;
    this.entries.delete(key);
    if (old?.path) void fs.promises.rm(old.path, { force: true }).catch(() => undefined);
  }

  owns(file: string): boolean {
    return [...this.entries.values()].some(entry => entry.path === file);
  }

  clear(): void {
    for (const key of this.jobs.keys()) this.drop(key);
    for (const key of this.entries.keys()) this.drop(key);
  }

  get(key: string, file: string, stream: boolean, signal?: AbortSignal): Promise<Audio | undefined> {
    const cached = this.entries.get(key);
    if (cached && (!stream || cached.wav || cached.path)) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return Promise.resolve(cached);
    }
    let job = this.jobs.get(key);
    if (!job) {
      const created: Job = { stream, controller: new AbortController(), listeners: 0,
        result: this.tail.then(() => this.decode(key, file, created)) };
      this.jobs.set(key, created);
      this.tail = created.result.then(() => undefined, () => undefined);
      job = created;
    }
    job.stream ||= stream;
    job.listeners++;
    const cancel = () => {
      if (--job.listeners === 0 && this.jobs.get(key) === job) {
        this.jobs.delete(key);
        job.controller.abort();
      }
    };
    signal?.addEventListener("abort", cancel, { once: true });
    return job.result.finally(() => signal?.removeEventListener("abort", cancel));
  }

  private async decode(key: string, file: string, job: Job): Promise<Audio | undefined> {
    let temporary: string | undefined;
    try {
      if (this.jobs.get(key) !== job) return;
      const run = (stream: boolean) => background<{ decoded?: Decoded; wave: Wave } | null>(
        "audio", { file, stream }, job.controller.signal);
      const startedAsStream = job.stream;
      let result = await run(startedAsStream);
      // 分析期间收到播放请求时，再按转码预算尝试生成 WAV，保留已经算出的波形。
      if (!startedAsStream && job.stream && !job.controller.signal.aborted) result = await run(true) ?? result;
      if (!result && startedAsStream && !job.controller.signal.aborted) result = await run(false);
      if (!result || this.jobs.get(key) !== job) return;
      const { decoded, wave } = result;
      const entry: Audio = { wave };
      if (job.stream && decoded) {
        const size = 44 + (decoded.channelData[0]?.length ?? 0) * decoded.channelData.length * 2;
        if (size > MAX_BYTES / 4) {
          temporary = path.join(this.directory, ".tmp-audio-" + randomUUID());
          await fs.promises.writeFile(temporary, wavBlocks(decoded), { signal: job.controller.signal });
          if (this.jobs.get(key) !== job) return;
          entry.path = temporary;
          temporary = undefined;
        } else entry.wav = toWavBuffer(decoded);
      }
      this.entries.delete(key);
      this.entries.set(key, entry);
      this.bytes += entry.wav?.length ?? 0;
      while (this.bytes > MAX_BYTES || this.entries.size > 8) this.drop(this.entries.keys().next().value!);
      return entry;
    } catch (error) {
      if (!job.controller.signal.aborted) throw error;
    } finally {
      if (this.jobs.get(key) === job) this.jobs.delete(key);
      if (temporary) await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}
