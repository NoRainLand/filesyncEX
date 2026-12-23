import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

/** 开发版从独立模块启动，单文件版从 pkg 资源读取已打包的 Worker。 */
export async function background<T>(name: "audio" | "snapshot", workerData: unknown, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const bundled = typeof __dirname === "string";
  const source = bundled
    ? await fs.promises.readFile(path.join(__dirname, name + ".worker.cjs"), "utf8")
    : new URL("./" + name + ".worker.js", import.meta.url);
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(source, {
      eval: bundled, workerData,
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    const abort = () => { void worker.terminate(); };
    signal.addEventListener("abort", abort, { once: true });
    let received = false;
    let result: T;
    worker.once("message", value => { result = value; received = true; });
    worker.once("error", reject);
    worker.once("exit", code => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (code || !received) reject(new Error(name + " worker exited: " + code));
      else resolve(result);
    });
  });
}
