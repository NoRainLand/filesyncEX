import type { MsgDataT } from "@filesyncex/protocol";

export class AudioController {
  audioMsgId: string | null = null;
  private audioEl: HTMLAudioElement | null = null;
  constructor(private host: HTMLElement & { playingId: string | null }, private failed: () => void) {}

  dispose(): void {
    const audio = this.audioEl;
    this.audioEl = null;
    this.audioMsgId = this.host.playingId = null;
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
  }
  private audioSrc(m: MsgDataT): string | null {
    const file = m.file;
    if (!file?.key) return file?.url ?? null;
    if (file.url) return file.url;
    return "/api/stream/" + encodeURIComponent(file.key);
  }
  /** 确保当前音频元素对应消息 m，返回它 */
  private ensureAudio(m: MsgDataT): HTMLAudioElement | null {
    const url = this.audioSrc(m);
    if (!url) return null;
    if (this.audioEl && this.audioMsgId === m.id) return this.audioEl;
    this.dispose();
    const a = new Audio(url);
    const stop = () => {
      if (this.audioEl !== a) return;
      this.host.playingId = null;
      this.audioEl = null;
      this.audioMsgId = null;
    };
    a.addEventListener("ended", stop);
    let fallback = url === m.file?.url && !!m.file.key;
    a.addEventListener("error", () => {
      if (this.audioEl !== a) return;
      if (!fallback) { this.failed(); return stop(); }
      fallback = false;
      a.src = "/api/stream/" + encodeURIComponent(m.file!.key!);
      void a.play().catch(() => { if (this.audioEl === a) { this.failed(); stop(); } });
    });
    a.addEventListener("timeupdate", () => this.updateWaveInd(m.id));
    this.audioEl = a;
    this.audioMsgId = m.id;
    return a;
  }
  toggleAudio(m: MsgDataT): void {
    if (this.host.playingId === m.id) { this.audioEl?.pause(); this.host.playingId = null; return; }
    const a = this.ensureAudio(m);
    if (!a) return;
    this.host.playingId = m.id;
    void a.play().catch(() => { if (this.audioEl === a && !a.error) this.host.playingId = null; });
  }
  /** 点击/拖动波形条跳转播放进度：元数据未就绪时先加载，就绪后跳转目标位置再播放（避免从 0 开始） */
  seekAudio(m: MsgDataT, ratio: number): void {
    const a = this.ensureAudio(m);
    if (!a) return;
    const setTime = (): void => {
      if (a.duration && isFinite(a.duration) && a.duration > 0) a.currentTime = ratio * a.duration;
    };
    const playFrom = (): void => {
      if (a.paused) { this.host.playingId = m.id; void a.play().catch(() => { if (this.audioEl === a && !a.error) this.host.playingId = null; }); }
    };
    if (a.readyState >= 1 && a.duration && isFinite(a.duration) && a.duration > 0) {
      setTime();
      this.updateWaveInd(m.id, ratio);
      playFrom();
    } else {
      // 新 Audio 元数据未就绪（duration 未知 → 直接设 currentTime 无效 → 会从 0 播）：先加载，就绪后跳转并播放
      const onMeta = (): void => { a.removeEventListener("loadedmetadata", onMeta); setTime(); this.updateWaveInd(m.id, ratio); playFrom(); };
      a.addEventListener("loadedmetadata", onMeta);
      a.load();
    }
  }
  /** 更新音频进度：桌面频谱整格高亮 .played（已播薄荷/未播灰）；移动进度条设 fill 宽度；竖线 .ind 定位 */
  private updateWaveInd(msgId: string, forced?: number): void {
    const wave = this.host.shadowRoot?.querySelector<HTMLElement>(`.card.audio[data-id="${msgId}"] .wave`);
    if (!wave) return;
    const a = this.audioEl && this.audioMsgId === msgId ? this.audioEl : null;
    const ratio = forced ?? (a && a.duration ? a.currentTime / a.duration : 0);
    const pct = Math.round(ratio * 100);
    // 桌面频谱：整格跳变 .played 高亮；移动进度条：fill 填充
    const bars = Array.from(wave.querySelectorAll("i.bar"));
    const n = bars.length;
    const played = Math.round(ratio * n);
    bars.forEach((bar, i) => bar.classList.toggle("played", i < played));
    const fill = wave.querySelector(".fill") as HTMLElement | null;
    if (fill) fill.style.width = `${pct}%`;
    const ind = wave.querySelector(".ind") as HTMLElement | null;
    if (ind) ind.style.left = `${pct}%`;
    // 暂停/播放中（进度 0<x<1）指示器保持显示；未播放/播完隐藏
    wave.classList.toggle("show-ind", ratio > 0 && ratio < 1);
  }
}
