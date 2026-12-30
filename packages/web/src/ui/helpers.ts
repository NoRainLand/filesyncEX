import { html } from "lit";

/**
 * 展示层工具函数（从 app.ts 抽出）：时间/大小格式化、文件名省略、文件类型判定、频谱条骨架。
 * 全部为纯函数（不依赖组件状态），便于单独维护与复用。
 */
/* ================= helpers ================= */

const p2 = (n: number) => String(n).padStart(2, "0");
/** 音频时长：mm:ss（超过 1 小时用 h:mm:ss） */
function fmtDur(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h > 0 ? `${h}:${p2(m)}:${p2(ss)}` : `${m}:${p2(ss)}`;
}
/** 消息时间：统一 YYYY/MM/DD HH:MM（年月日时分） */
function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}
/** 剪贴板图片使用粘贴时的本地时间，日期顺序为年、日、月。 */
export function namePastedImage(file: File, now: Date, names: Set<string>): File {
  if (fileKind(file.name, file.type) !== "image") return file;
  const date = `${now.getFullYear()}${p2(now.getDate())}${p2(now.getMonth() + 1)}`;
  const time = `${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  const subtype = file.type.split("/")[1]?.split("+")[0];
  const ext = file.name.match(/\.([a-z0-9]+)$/i)?.[1] || subtype || "png";
  const base = `IMG_COPY_${date}_${time}`;
  let filename = `${base}.${ext}`;
  let sequence = 1;
  while (names.has(filename)) filename = `${base}_${++sequence}.${ext}`;
  names.add(filename);
  return new File([file], filename, { type: file.type, lastModified: file.lastModified });
}

/* 日期分组（dayLabel）/ 文件类型（fmtType）已迁移到 i18n.ts，按当前语言返回中/英文 */
const fmtSize = (n: number): string => {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
};
/** 文件名省略总长：移动端 24（前 10 字符，效果经用户确认），桌面端 36（前面保留更多，屏幕宽） */
const fileNameMax = () => (window.innerWidth <= 640 ? 24 : 36);
/** 将省略号留在可压缩的前段，窄屏再次截断时仍只显示一个省略号。 */
function fileNameParts(name: string, max: number): [string, string] {
  const chars = Array.from(name);
  const dot = chars.lastIndexOf(".");
  const stemEnd = dot > 0 && chars.length - dot <= 12 ? dot : chars.length;
  if (chars.length <= max) return [chars.slice(0, stemEnd).join(""), chars.slice(stemEnd).join("")];
  const head = Math.max(6, Math.floor(max * 0.45));
  const extLength = chars.length - stemEnd;
  const tail = Math.min(4, Math.max(0, max - head - 1 - extLength));
  return [chars.slice(0, head).join("") + "…", chars.slice(stemEnd - tail).join("")];
}

function ellipsizeFileName(name: string, max = fileNameMax()): string {
  return fileNameParts(name, max).join("");
}

export function fileLabel(name: string | undefined, fallback = "", multiline = false) {
  if (!name) return html`<span class="name">${fallback}</span>`;
  const [stem, suffix] = fileNameParts(name, multiline ? Infinity : fileNameMax());
  return html`<span class="name" title=${name}><span class="stem">${stem}</span>${suffix}</span>`;
}
/* fmtType 已迁移到 i18n.ts */
/** 文件类型 → 消息 kind（与服务器 kindOf 一致）：用于上传占位卡匹配真实消息尺寸 */
function fileKind(name: string, mime?: string): "image" | "audio" | "video" | "file" {
  if (mime) {
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("audio/")) return "audio";
    if (mime.startsWith("video/")) return "video";
  }
  const ext = name.split(".").pop()?.toLowerCase();
  if (ext && ["jpg", "jpeg", "png", "gif", "webp", "bmp", "svg"].includes(ext)) return "image";
  if (ext && ["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"].includes(ext)) return "audio";
  if (ext && ["mp4", "webm", "mov", "mkv", "avi"].includes(ext)) return "video";
  return "file";
}

/** 缺少音频数据时只画进度轨道。窄屏合并相邻时间段的能量，保留短促声音。 */
function waveBars(peaks?: readonly number[]) {
  if (!peaks?.length) return html`<i class="wave-track"></i>`;
  const count = window.innerWidth <= 640 ? 32 : 96;
  return Array.from({ length: count }, (_, i) => {
    const start = Math.floor(i * peaks.length / count);
    const end = Math.max(start + 1, Math.floor((i + 1) * peaks.length / count));
    let energy = 0;
    for (let j = start; j < end; j++) energy += peaks[j]! ** 2;
    const height = Math.max(4, Math.sqrt(energy / (end - start)));
    return html`<i class="bar" style="height:${height.toFixed(1)}%"></i>`;
  });
}

export { fmtTime, fmtSize, fmtDur, ellipsizeFileName, fileNameMax, fileKind, waveBars };

