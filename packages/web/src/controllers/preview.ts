export class PreviewGestures {
  constructor(private host: HTMLElement) {}
  private pvZoom = { s: 1, tx: 0, ty: 0, bx: 0, by: 0, init: false };
  private pvDrag = { active: false, sx: 0, sy: 0, stx: 0, sty: 0 };

  reset() {
    this.onDragEnd();
    this.touchEnd();
    this.pvZoom = { s: 1, tx: 0, ty: 0, bx: 0, by: 0, init: false };
  }

  bind() {
    const img = this.host.shadowRoot?.querySelector<HTMLImageElement>(".viewer .vbody.pv-img img.ph");
    if (img && !img.dataset.pvBound) {
      img.dataset.pvBound = "1";
      img.addEventListener("wheel", (e) => this.zoomPreview(e), { passive: false });
      img.addEventListener("touchstart", (e) => this.touchStart(e), { passive: false });
      img.addEventListener("touchmove", (e) => this.touchMove(e), { passive: false });
      img.addEventListener("touchend", () => this.touchEnd());
      img.addEventListener("touchcancel", () => this.touchEnd());
    }
  }
  /** 图片预览滚轮缩放：以鼠标位置为锚点（translate + scale，无 transform-origin 累积漂移） */
  private zoomPreview(e: WheelEvent): void {
    e.preventDefault();
    const img = e.currentTarget as HTMLElement;
    const z = this.pvZoom;
    if (!z.init) {
      const r = img.getBoundingClientRect();
      z.bx = r.left; z.by = r.top; z.init = true;
    }
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const s2 = Math.min(8, Math.max(1, z.s * factor));
    // 鼠标点的图像坐标（未变换坐标系）
    const px = (e.clientX - z.bx - z.tx) / z.s;
    const py = (e.clientY - z.by - z.ty) / z.s;
    z.s = s2;
    z.tx = e.clientX - z.bx - px * z.s;
    z.ty = e.clientY - z.by - py * z.s;
    // 回到原始尺寸：直接清空 transform（避免 translate 残留）
    if (z.s <= 1.001) {
      z.tx = 0; z.ty = 0; z.s = 1; z.init = false;
      img.style.transform = "";
      return;
    }
    img.style.transform = `translate(${z.tx}px, ${z.ty}px) scale(${z.s})`;
  }
  /** 图片按住拖动查看（仅图片放大或大于窗体时） */
  startDrag(e: MouseEvent): void {
    e.preventDefault();
    const img = e.currentTarget as HTMLElement;
    const z = this.pvZoom;
    if (!z.init) {
      const r = img.getBoundingClientRect();
      z.bx = r.left; z.by = r.top; z.init = true;
    }
    // 仅当放大 或 图片大于窗体时可拖动
    const vr = img.parentElement?.getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    const big = z.s > 1.001 || (!!vr && (ir.width > vr.width + 1 || ir.height > vr.height + 1));
    if (!big) return;
    this.pvDrag = { active: true, sx: e.clientX, sy: e.clientY, stx: z.tx, sty: z.ty };
    window.addEventListener("mousemove", this.onDragMove);
    window.addEventListener("mouseup", this.onDragEnd);
  }
  private onDragMove = (e: MouseEvent): void => {
    const d = this.pvDrag;
    if (!d.active) return;
    const z = this.pvZoom;
    z.tx = d.stx + (e.clientX - d.sx);
    z.ty = d.sty + (e.clientY - d.sy);
    const img = this.host.shadowRoot?.querySelector(".viewer.open .vbody .ph");
    if (img instanceof HTMLElement) img.style.transform = `translate(${z.tx}px, ${z.ty}px) scale(${z.s})`;
  };
  private onDragEnd = (): void => {
    this.pvDrag.active = false;
    window.removeEventListener("mousemove", this.onDragMove);
    window.removeEventListener("mouseup", this.onDragEnd);
  };
  /** 移动端图片双指缩放 / 单指平移（围绕图片当前中心缩放，双指收拢/张开 + 单指拖动） */
  private pvTouch: { type: "pinch" | "pan"; d0: number; s0: number; x: number; y: number } | null = null;
  private touchDist(e: TouchEvent): number {
    return Math.hypot(e.touches[0]!.clientX - e.touches[1]!.clientX, e.touches[0]!.clientY - e.touches[1]!.clientY);
  }
  private touchStart(e: TouchEvent): void {
    e.preventDefault();
    const z = this.pvZoom;
    const img = e.currentTarget as HTMLElement;
    if (!z.init) { const r = img.getBoundingClientRect(); z.bx = r.left; z.by = r.top; z.init = true; }
    if (e.touches.length >= 2) {
      this.pvTouch = { type: "pinch", d0: this.touchDist(e), s0: z.s, x: 0, y: 0 };
    } else if (e.touches.length === 1) {
      this.pvTouch = { type: "pan", d0: 0, s0: 0, x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
    }
  }
  private touchMove(e: TouchEvent): void {
    e.preventDefault();
    const z = this.pvZoom;
    const g = this.pvTouch;
    const img = e.currentTarget as HTMLElement;
    if (!g || !img) return;
    if (g.type === "pinch" && e.touches.length >= 2) {
      const s2 = Math.min(8, Math.max(1, (g.s0 * this.touchDist(e)) / g.d0));
      const r = img.getBoundingClientRect();
      const k = s2 / z.s;
      z.tx += (r.width / 2) * (1 - k);
      z.ty += (r.height / 2) * (1 - k);
      z.s = s2;
      if (z.s <= 1.001) { z.tx = 0; z.ty = 0; z.s = 1; img.style.transform = ""; }
      else img.style.transform = `translate(${z.tx}px, ${z.ty}px) scale(${z.s})`;
    } else if (g.type === "pan" && e.touches.length === 1 && z.s > 1.001) {
      z.tx += e.touches[0]!.clientX - g.x;
      z.ty += e.touches[0]!.clientY - g.y;
      g.x = e.touches[0]!.clientX;
      g.y = e.touches[0]!.clientY;
      img.style.transform = `translate(${z.tx}px, ${z.ty}px) scale(${z.s})`;
    }
  }
  private touchEnd(): void { this.pvTouch = null; }
}
