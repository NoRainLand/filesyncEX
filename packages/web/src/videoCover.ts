import { apiUploadCover } from "./api.js";

/** 视频首帧封面：本地取帧（ObjectURL + video + canvas）→ 上传到服务器 → 返回 coverKey；失败返回 undefined */
export async function extractVideoCover(file: File, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) return;
  const v = document.createElement("video");
  let url: string | undefined;
  try {
    url = URL.createObjectURL(file);
    v.muted = true;
    v.preload = "auto";
    v.src = url;
    await new Promise<void>((res, rej) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", failed);
        v.onloadeddata = v.onerror = null;
      };
      const failed = () => { cleanup(); rej(new Error("video load fail")); };
      const timer = setTimeout(failed, 10000);
      signal.addEventListener("abort", failed, { once: true });
      v.onloadeddata = () => { cleanup(); res(); };
      v.onerror = failed;
    });
    // seek 强制解码一帧再取（loadeddata 直接 drawImage 可能拿到黑帧）；纯黑自动换时间点重试
    const canvas = await grabVideoFrame(v, signal);
    if (!canvas) return undefined;
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.7));
    if (!blob || signal.aborted) return undefined;
    return await apiUploadCover(blob, signal);
  } catch {
    return undefined;
  } finally {
    v.removeAttribute("src");
    v.load();
    if (url) URL.revokeObjectURL(url);
  }
}

/** 取视频一帧做封面：从前往后梯度采样 + 「亮度区间 + 对比度」评分，首个合格即停；全不合格取最高分；全部失败返回 null */
export async function grabVideoFrame(v: HTMLVideoElement, signal?: AbortSignal): Promise<HTMLCanvasElement | null> {
  const dur = v.duration && isFinite(v.duration) ? v.duration : 0;
  const candidates = [0.3, 1, 2, 3, 5, 8];
  if (dur > 0) {
    // 追加按比例的中后段采样（短视频自动 clamp），长视频封面更居中
    candidates.push(dur * 0.15, dur * 0.3);
  }
  let best: { c: HTMLCanvasElement; score: number } | null = null;
  const times = new Set(candidates.map(base => dur > 0 ? Math.min(base, dur * 0.9) : base));
  for (const t of times) {
    signal?.throwIfAborted();
    await new Promise<void>((res) => {
      const finish = () => {
        clearTimeout(timer);
        v.removeEventListener("seeked", finish);
        signal?.removeEventListener("abort", finish);
        res();
      };
      const timer = setTimeout(finish, 800);
      v.addEventListener("seeked", finish);
      signal?.addEventListener("abort", finish, { once: true });
      try {
        v.currentTime = t;
      } catch {
        finish();
      }
    });
    signal?.throwIfAborted();
    const got = drawVideoFrame(v);
    if (!got) continue;
    if (got.score >= 1) return got.c; // 合格：亮度在区间且对比度足够
    if (!best || got.score > best.score) best = got;
  }
  return best ? best.c : null;
}

/** 把 video 当前帧绘制到 canvas，并计算「亮度 + 对比度」画面分；黑场/白闪/未解码帧分低 */
function drawVideoFrame(v: HTMLVideoElement): { c: HTMLCanvasElement; score: number } | null {
  const c = document.createElement("canvas");
  const scale = Math.min(1, 960 / Math.max(v.videoWidth, v.videoHeight));
  c.width = Math.max(1, Math.round(v.videoWidth * scale));
  c.height = Math.max(1, Math.round(v.videoHeight * scale));
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(v, 0, 0, c.width, c.height);
  try {
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const samples: number[] = [];
    let sum = 0;
    for (let i = 0; i < d.length; i += 4 * 101) {
      const luma = ((d[i] ?? 0) + (d[i + 1] ?? 0) + (d[i + 2] ?? 0)) / 3;
      samples.push(luma);
      sum += luma;
    }
    const n = samples.length;
    if (n === 0) return null;
    const avg = sum / n;
    let varSum = 0;
    for (const s of samples) varSum += (s - avg) * (s - avg);
    const variance = varSum / n;
    // 亮度分：平均亮度落在 [30,225] 给满分（过暗=黑场、过亮=白闪，线性衰减）
    const L_MIN = 30, L_MAX = 225;
    const lumaScore = avg < L_MIN ? Math.max(0, avg / L_MIN)
      : avg > L_MAX ? Math.max(0, (255 - avg) / (255 - L_MAX)) : 1;
    // 对比度分：方差越高越可能有内容，≥150 满分
    const varScore = Math.min(1, variance / 150);
    const score = lumaScore * 0.5 + varScore * 0.5;
    return { c, score };
  } catch {
    return null; // 读取受限忽略
  }
}
