import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Writable } from "node:stream";
import { ZipFile } from "yazl";
import type { SyncEngine } from "@filesyncex/core";
import { APP_VERSION } from "./version.js";

import type { SnapshotState } from "./snapshot.js";
export type Snapshot = (destination: string, signal: AbortSignal) => SnapshotState | Promise<SnapshotState>;

/** 先固定快照和附件，清理或删除消息时仍可读完本次归档。 */
export async function exportBackup(out: Writable, directory: string, engine: SyncEngine, snapshot?: Snapshot, progress?: (done: number, total: number, bytes: number) => void): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  out.once("close", abort);
  const staging = await fs.promises.mkdtemp(path.join(directory, ".export-"));
  const database = path.join(staging, "filesync.db");
  try {
    const state = await snapshot?.(database, controller.signal);
    const messages = state ? undefined : await engine.listMessages();
    const files: SnapshotState["files"] = state?.files ?? (await fs.promises.readdir(directory, { withFileTypes: true }))
      .filter(entry => entry.isFile() && !entry.name.startsWith(".tmp-"))
      .map(entry => ({ key: entry.name, size: null }));
    async function pin(file: SnapshotState["files"][number]) {
      const { key, size } = file;
      if (key !== path.basename(key)) throw new Error("附件名称无效");
      const source = path.join(directory, key);
      const stat = await fs.promises.lstat(source);
      if (!stat.isFile() || (size !== null && stat.size !== size)) throw new Error("附件大小异常：" + key);
      file.size = stat.size;
      const pinned = path.join(staging, key);
      try { await fs.promises.link(source, pinned); }
      catch { await fs.promises.copyFile(source, pinned, fs.constants.COPYFILE_EXCL); }
    }
    progress?.(0, files.length, 0);
    for (let i = 0; i < files.length; i += 8) {
      controller.signal.throwIfAborted();
      const batch = await Promise.allSettled(files.slice(i, i + 8).map(pin));
      for (const result of batch) if (result.status === "rejected") throw result.reason;
      progress?.(Math.min(i + 8, files.length), files.length, 0);
    }
    controller.signal.throwIfAborted();
    const archive = new ZipFile();
    archive.on("error", error => out.destroy(error));
    const options = { compress: false };
    // 按归档顺序打开流，避免一次性对全部文件再次发起 stat 和打开请求。
    function addFile(source: string, name: string, size: number) {
      archive.addReadStreamLazy(name, { ...options, size }, callback => {
        const stream = fs.createReadStream(source, { signal: controller.signal });
        stream.once("error", error => out.destroy(error));
        callback(null, stream);
      });
    }
    if (state) addFile(database, "filesync.db", (await fs.promises.stat(database)).size);
    else archive.addBuffer(Buffer.from(JSON.stringify(messages)), "messages.json", options);
    for (const { key, size } of files) addFile(path.join(staging, key), "uploads/" + key, size!);
    const manifest = { version: APP_VERSION, createdAt: new Date(), messages: state?.messages ?? messages?.length, attachments: files.length };
    archive.addBuffer(Buffer.from(JSON.stringify(manifest)), "manifest.json", options);
    let bytes = 0;
    const transfer = pipeline(archive.outputStream, out);
    if (progress) archive.outputStream.on("data", chunk => {
      bytes += chunk.length;
      progress(files.length, files.length, bytes);
    });
    archive.end();
    await transfer;
  } finally {
    controller.abort();
    out.off("close", abort);
    await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}
