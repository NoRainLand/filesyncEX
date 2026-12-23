import { digestFile } from "./fingerprint.js";

self.onmessage = async ({ data }: MessageEvent<{file: Blob; chunkSize: number}>) => {
  try {
    const result = await digestFile(data.file, data.chunkSize, bytes => self.postMessage(bytes));
    self.postMessage(result);
  } catch { self.postMessage(null); }
};
