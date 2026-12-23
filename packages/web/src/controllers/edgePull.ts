/** 只移动触底或触顶后继续拖出的内容，滚动位置和惯性由浏览器管理。 */
export class EdgePull {
  private drag?: { viewport: HTMLElement; content: HTMLElement; x: number; y: number; pull: number };

  start = (event: TouchEvent) => {
    this.release();
    const touch = event.touches[0];
    if (!touch || event.touches.length !== 1 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const target = event.composedPath()[0];
    if (!(target instanceof Element) || target.closest("input, textarea")) return;
    const viewport = target.closest<HTMLElement>(".list, .settings-panel .panel");
    if (!viewport || (innerWidth > 640 && viewport.matches(".list"))) return;
    const content = viewport.querySelector<HTMLElement>(".pull-clip > *");
    if (!content || viewport.scrollHeight <= viewport.clientHeight) return;
    this.drag = { viewport, content, x: touch.clientX, y: touch.clientY, pull: 0 };
  };

  move = (event: TouchEvent) => {
    const drag = this.drag;
    if (!drag) return;
    const touch = event.touches[0];
    if (!touch || event.touches.length !== 1) return this.release();
    const { viewport, content, pull } = drag;
    const dy = touch.clientY - drag.y;
    const dx = touch.clientX - drag.x;
    drag.y = touch.clientY;
    drag.x = touch.clientX;
    if (!pull && Math.abs(dx) > Math.abs(dy)) return;

    const bottom = viewport.scrollHeight - viewport.clientHeight;
    const next = viewport.scrollTop <= 0 ? Math.max(0, pull + dy)
      : viewport.scrollTop >= bottom - 1 ? Math.min(0, pull + dy) : 0;
    if (next === pull) return;
    drag.pull = next;
    if (!next) return this.reset(content);
    const limit = Math.min(72, viewport.clientHeight * 0.15);
    const offset = limit * next / (limit * 2 + Math.abs(next));
    content.style.transition = "none";
    content.style.transform = `translateY(${offset}px)`;
  };

  release = () => {
    if (this.drag?.pull) this.reset(this.drag.content);
    this.drag = undefined;
  };

  private reset(content: HTMLElement) {
    content.style.removeProperty("transition");
    content.style.removeProperty("transform");
  }
}
