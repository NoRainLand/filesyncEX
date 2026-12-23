import fs from "node:fs";
import decodeAAC, { decoder as createAAC } from "@audio/decode-aac";       // M4A/AAC/ALAC
import decodeMP3, { decoder as createMP3 } from "@audio/decode-mp3";       // MP3
import decodeFLAC, { decoder as createFLAC } from "@audio/decode-flac";     // FLAC
import decodeVorbis, { decoder as createVorbis } from "@audio/decode-vorbis"; // OGG/Vorbis
import decodeOpus, { decoder as createOpus } from "@audio/decode-opus";     // OGG/Opus

/* ---------- 音频解码：按格式选解码器（WASM 内嵌、零外置二进制），WAV 用内置解析。
   大文件按块提取波形，转码仍受整文件内存预算限制。 ---------- */

export interface Decoded {
  channelData: Float32Array[];
  sampleRate: number;
}

/** 识别音频格式（读魔数） */
type AudioKind = "wav" | "mp3" | "flac" | "ogg" | "opus" | "m4a" | "aac" | null;
function detectKind(buf: Buffer): AudioKind {
  if (buf.length < 12) return null;
  // WAV: RIFF....WAVE
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE") return "wav";
  // FLAC: fLaC
  if (buf.toString("ascii", 0, 4) === "fLaC") return "flac";
  // OGG: OggS —— 容器内区分 Vorbis（\x01vorbis）与 Opus（OpusHead）
  if (buf.toString("ascii", 0, 4) === "OggS") {
    const head = buf.toString("latin1", 0, Math.min(buf.length, 65536));
    return head.includes("OpusHead") ? "opus" : "ogg";
  }
  // MP4/M4A: 第 4~8 字节 box type = ftyp
  if (buf.toString("ascii", 4, 8) === "ftyp") return "m4a";
  // MP3: ID3 标签 或 MPEG 帧同步字 0xFFEx
  if (buf.toString("ascii", 0, 3) === "ID3") return "mp3";
  if (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) {
    // MPEG-1 MP3（如 FF FB）也以 12 个 1 开头。ADTS 的 layer 必须为 00，
    // MPEG ID 和 CRC 标志可变，因此只匹配 FF F0/F1/F8/F9。
    return (buf[1]! & 0xf6) === 0xf0 ? "aac" : "mp3";
  }
  return null;
}

/** 通用解码：读文件 → 识别格式 → 解码为多声道 PCM；失败返回 null */
export async function decodeToChannels(p: string): Promise<Decoded | null> {
  let buf: Buffer;
  try {
    if ((await fs.promises.stat(p)).size > 64 * 1024 * 1024) return null;
    buf = await fs.promises.readFile(p);
  } catch {
    return null;
  }
  const kind = detectKind(buf);
  if (!kind) return null;
  // 压缩音频的解码器一次返回所有通道，按格式预留 PCM 工作空间。
  const expansion = kind === "wav" ? 4 : kind === "flac" ? 8 : 32;
  if (buf.length * expansion > 256 * 1024 * 1024) return null;
  // WAV：内置解析（同步，零依赖）→ 转 channelData
  if (kind === "wav") return decodeWav(buf);
  // 其他格式：WASM 解码器（wasm 内嵌在 JS 里，无外置二进制）
  try {
    if (kind === "mp3") return await decodeMP3(buf);
    if (kind === "flac") return await decodeFLAC(buf);
    if (kind === "ogg") return await decodeVorbis(buf);
    if (kind === "opus") return await decodeOpus(buf);
    return await decodeAAC(buf); // m4a 与 ADTS AAC 裸流
  } catch {
    return null;
  }
}

/** 内置 WAV 解析：解码为多声道 Float32（format code 1=PCM、3=IEEE float、0xFFFE=extensible 读 subformat） */
function wavLayout(buf: Buffer, fileSize: number) {
  if (buf.length < 44) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;

  let fmt: { channels: number; bits: number; float: boolean; sampleRate: number } | null = null;
  let dataStart = -1;
  let dataLen = 0;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") {
      if (size < 16 || off + 24 > buf.length) break;
      const formatCode = buf.readUInt16LE(off + 8);
      const channels = buf.readUInt16LE(off + 10);
      const sampleRate = buf.readUInt32LE(off + 12);
      const bits = buf.readUInt16LE(off + 22);
      let float = false;
      if (formatCode === 1) float = false;
      else if (formatCode === 3) float = true;
      else if (formatCode === 0xfffe && off + 40 <= buf.length) {
        // WAVE_FORMAT_EXTENSIBLE：前 2 字节 subformat = GUID 前 16bit
        const sub = buf.readUInt16LE(off + 32);
        if (sub === 1) float = false;
        else if (sub === 3) float = true;
        else return null;
      } else return null; // ADPCM 等不支持的压缩格式
      fmt = { channels, bits, float, sampleRate };
    } else if (id === "data") {
      dataStart = off + 8;
      dataLen = size === 0xffffffff ? fileSize - dataStart : size;
    }
    off += 8 + size + (size % 2);
    if (fmt && dataStart >= 0) break;
  }
  if (!fmt || dataStart < 0 || dataLen <= 0) return null;

  if (dataStart + dataLen > fileSize || !fmt.sampleRate || !fmt.channels || fmt.channels > 32) return null;
  if (!(fmt.float ? [32, 64] : [8, 16, 24, 32]).includes(fmt.bits)) return null;
  const bytes = fmt.bits / 8;
  const frameSize = bytes * fmt.channels;
  const sampleCount = Math.floor(dataLen / frameSize);
  if (sampleCount < 2) return null;

  return { ...fmt, dataStart, frameSize, sampleCount, bytes };
}

type WavLayout = NonNullable<ReturnType<typeof wavLayout>>;
function readSample(buf: Buffer, at: number, fmt: WavLayout): number {
  if (fmt.float) return fmt.bits === 32 ? buf.readFloatLE(at) : buf.readDoubleLE(at);
  if (fmt.bits === 8) return (buf[at]! - 128) / 128;
  if (fmt.bits === 16) return buf.readInt16LE(at) / 32768;
  if (fmt.bits === 24) return buf.readIntLE(at, 3) / 8388608;
  return buf.readInt32LE(at) / 2147483648;
}

function decodeWav(buf: Buffer): Decoded | null {
  const fmt = wavLayout(buf, buf.length);
  if (!fmt) return null;
  const { sampleCount, dataStart, frameSize, bytes } = fmt;
  // 逐通道构建 Float32Array
  const channelData: Float32Array[] = [];
  for (let c = 0; c < fmt.channels; c++) channelData.push(new Float32Array(sampleCount));
  for (let i = 0; i < sampleCount; i++) {
    for (let c = 0; c < fmt.channels; c++) channelData[c]![i] = readSample(buf, dataStart + i * frameSize + c * bytes, fmt);
  }
  return { channelData, sampleRate: fmt.sampleRate };
}

export const PEAK_BUCKETS = 96;

/** 按时间累积多声道均方能量。长录音合并相邻时间段，保持固定的统计空间。 */
class Envelope {
  private sums = new Float64Array(4096);
  private span = 1;
  private frames = 0;
  private rate = 0;

  add({ channelData, sampleRate }: Decoded): void {
    const length = channelData[0]?.length ?? 0;
    if (!length || !sampleRate) return;
    this.rate = sampleRate;
    for (let i = 0; i < length; i++) {
      let energy = 0;
      for (const channel of channelData) {
        const sample = channel[i] ?? 0;
        if (Number.isFinite(sample)) energy += sample * sample;
      }
      this.push(energy / channelData.length);
    }
  }

  addWav(buf: Buffer, fmt: WavLayout): void {
    this.rate = fmt.sampleRate;
    for (let offset = 0; offset + fmt.frameSize <= buf.length; offset += fmt.frameSize) {
      let energy = 0;
      for (let c = 0; c < fmt.channels; c++) {
        const sample = readSample(buf, offset + c * fmt.bytes, fmt);
        if (Number.isFinite(sample)) energy += sample * sample;
      }
      this.push(energy / fmt.channels);
    }
  }

  private push(energy: number): void {
    const sums = this.sums;
    if (this.frames === sums.length * this.span) {
      for (let i = 0; i < sums.length / 2; i++) sums[i] = sums[i * 2]! + sums[i * 2 + 1]!;
      sums.fill(0, sums.length / 2);
      this.span *= 2;
    }
    const index = Math.floor(this.frames / this.span);
    sums[index] = sums[index]! + energy;
    this.frames++;
  }

  finish(buckets = PEAK_BUCKETS): { peaks: number[]; dur: number } {
    if (!this.frames || !this.rate) return { peaks: [], dur: 0 };
    const count = Math.ceil(this.frames / this.span);
    const levels = Array.from({ length: buckets }, (_, i) => {
      const start = Math.floor(i * count / buckets);
      const end = Math.max(start + 1, Math.floor((i + 1) * count / buckets));
      let sum = 0;
      for (let j = start; j < end; j++) sum += this.sums[j]!;
      const frames = Math.min(end * this.span, this.frames) - start * this.span;
      return Math.sqrt(sum / frames);
    });
    const max = Math.max(...levels);
    const peaks = levels.map(level => max ? Math.round(100 * level / max) : 0);
    return { peaks, dur: this.frames / this.rate };
  }
}

export function computePeaks(decoded: Decoded, buckets = PEAK_BUCKETS) {
  const envelope = new Envelope();
  envelope.add(decoded);
  return envelope.finish(buckets);
}

/** 仅分析波形时无需把整首歌解码为常驻内存的 PCM。 */
export async function streamPeaks(file: string) {
  const input = await fs.promises.open(file, "r");
  try {
    const { size } = await input.stat();
    const header = Buffer.alloc(Math.min(size, 65536));
    await input.read(header, 0, header.length, 0);
    const kind = detectKind(header);
    if (!kind) return null;
    const envelope = new Envelope();
    if (kind === "wav") {
      const fmt = wavLayout(header, size);
      if (!fmt) {
        // WAV 的封面等附加块可能把 data 推到首个读取窗口之外。
        const decoded = await decodeToChannels(file);
        return decoded ? computePeaks(decoded) : null;
      }
      const block = Buffer.alloc(fmt.frameSize * 4096);
      const end = fmt.dataStart + fmt.sampleCount * fmt.frameSize;
      for (let offset = fmt.dataStart; offset < end; offset += block.length) {
        const length = Math.min(block.length, end - offset);
        const { bytesRead } = await input.read(block, 0, length, offset);
        if (bytesRead !== length) return null;
        envelope.addWav(block.subarray(0, length), fmt);
      }
    } else {
      const create = { mp3: createMP3, flac: createFLAC, ogg: createVorbis, opus: createOpus, aac: createAAC, m4a: createAAC }[kind];
      const decoder = await create();
      try {
        // M4A 在读到 moov 前会缓存所有输入，限制尚未产出采样的缓冲量。
        let pending = 0;
        let started = false;
        for await (const chunk of input.createReadStream({ start: 0, autoClose: false })) {
          if (kind === "m4a" && !started) {
            pending += chunk.length;
            if (pending > 8 * 1024 * 1024) return null;
          }
          const decoded = await decoder.decode(chunk);
          if (decoded.channelData[0]?.length) started = true;
          envelope.add(decoded);
        }
        if (decoder.flush) envelope.add(await decoder.flush());
      } finally { decoder.free(); }
    }
    return envelope.finish();
  } finally { await input.close(); }
}

/** 转码流：把解码后的多声道 PCM 编码为 16-bit PCM WAV Buffer（浏览器原生可播） */
export { wavBlocks, toWavBuffer } from "./wavOutput.js";
