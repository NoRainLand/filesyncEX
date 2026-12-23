import { parentPort, workerData } from "node:worker_threads";
import { computePeaks, decodeToChannels, streamPeaks } from "./wave.js";

async function decode() {
  if (!workerData.stream) {
    const wave = await streamPeaks(workerData.file);
    return parentPort!.postMessage(wave?.peaks.length ? { wave } : null);
  }
  const decoded = await decodeToChannels(workerData.file);
  if (!decoded?.channelData.length) return parentPort!.postMessage(null);
  const buffers = [...new Set(decoded.channelData.map(channel => channel.buffer as ArrayBuffer))];
  if (buffers.reduce((sum, buffer) => sum + buffer.byteLength, 0) > 256 * 1024 * 1024) {
    return parentPort!.postMessage(null);
  }
  // 转移而非复制采样数据，播放请求和波形请求共用解码结果。
  parentPort!.postMessage({ wave: computePeaks(decoded), decoded }, buffers);
}
void decode();
