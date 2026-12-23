import type { Decoded } from "./wave.js";

export function* wavBlocks(decoded: Decoded): Generator<Buffer> {
  const { channelData, sampleRate } = decoded;
  const ch = channelData.length;
  const n = channelData[0]?.length ?? 0;
  const dataSize = n * ch * 2; // 16bit
  const buf = Buffer.alloc(44);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * ch * 2, 28); // byte rate
  buf.writeUInt16LE(ch * 2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  yield buf;
  for (let start = 0; start < n; start += 32768) {
    const end = Math.min(start + 32768, n);
    const block = Buffer.allocUnsafe((end - start) * ch * 2);
    let offset = 0;
    for (let i = start; i < end; i++) {
      for (const channel of channelData) {
        const sample = Math.max(-1, Math.min(1, channel[i] ?? 0));
        block.writeInt16LE(Math.round(sample * 32767), offset);
        offset += 2;
      }
    }
    yield block;
  }
}

export function toWavBuffer(decoded: Decoded): Buffer {
  return Buffer.concat([...wavBlocks(decoded)]);
}
