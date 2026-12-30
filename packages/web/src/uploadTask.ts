import { uploadFile } from "./api.js";
import type { UploadRec } from "./ui/messages.js";
import { extractVideoCover } from "./videoCover.js";

/** 首次发送与手动重试共用进度、封面和占位消息 ID。 */
export async function runUpload(rec: UploadRec, file: File, refresh: () => void, signal: AbortSignal, save: () => void) {
  rec.verifyPct = undefined;
  rec.sent = undefined;
  rec.phase = "preparing";
  refresh();
  if (rec.kind === "video" && !rec.coverKey) rec.coverKey = await extractVideoCover(file, signal);
  signal.throwIfAborted();
  return uploadFile(file, (sent, total) => {
    if (signal.aborted || rec.realId) return;
    const pct = total ? Math.min(100, Math.floor(sent * 100 / total)) : 0;
    if (rec.pct === pct) return;
    rec.sent = sent;
    rec.pct = pct;
    if (rec.pct > 0) rec.phase = undefined;
    refresh();
  }, rec.coverKey, phase => {
    if (signal.aborted || rec.realId || rec.phase === phase) return;
    rec.phase = phase;
    if (phase === "finishing") rec.pct = 100;
    refresh();
  }, rec.msgId, bytes => {
    if (signal.aborted || rec.realId) return;
    const pct = Math.floor(bytes * 100 / file.size);
    if (pct === rec.verifyPct) return;
    rec.verifyPct = pct;
    refresh();
  }, signal, (cacheKey, uploadId) => {
    rec.cacheKey = cacheKey;
    rec.uploadId = uploadId;
    save();
  });
}
