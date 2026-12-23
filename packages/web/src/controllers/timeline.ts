import type { MsgDataT } from "@filesyncex/protocol";

/** 两端按阅读顺序排列。保留可见行上下各两个视口，离屏行以实测高度占位。 */
export class Timeline {
  unread = 0;
  following = true;
  private heights = new Map<string, number>();
  private viewport?: HTMLElement;
  private frame = 0;
  private lastTop = 0;
  private anchor?: { id: string; top: number };
  private measured = new ResizeObserver(entries => {
    let changed = false;
    for (const { target, contentRect } of entries) {
      const id = (target as HTMLElement).dataset.row;
      if (id && contentRect.height && this.heights.get(id) !== contentRect.height) {
        this.heights.set(id, contentRect.height);
        changed = true;
      }
    }
    if (changed) this.schedule();
  });
  constructor(private redraw: () => void) {}

  observe(el: Element) { this.measured.observe(el); }
  unobserve(el: Element) { this.measured.unobserve(el); }

  private schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.redraw();
    });
  }

  private scroll = () => {
    const el = this.viewport;
    if (!el) return;
    if (innerWidth <= 640) {
      // 行高变化也会触发滚动事件。只有向历史消息移动时才解除跟随。
      const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
      this.following = atBottom || (this.following && el.scrollTop >= this.lastTop);
      this.lastTop = el.scrollTop;
    } else {
      this.following = el.scrollTop < 48;
    }
    if (this.following) this.unread = 0;
    this.anchor = undefined;
    this.schedule();
  };

  bind(root: ShadowRoot) {
    const el = root.querySelector<HTMLElement>(innerWidth <= 640 ? ".list" : ".container");
    if (!el || el === this.viewport) return;
    this.viewport?.removeEventListener("scroll", this.scroll);
    this.viewport = el;
    this.lastTop = el.scrollTop;
    el.addEventListener("scroll", this.scroll, { passive: true });
    this.heights.clear();
  }

  capture() {
    const el = this.viewport;
    if (!el || this.following || this.anchor) return;
    const top = el.getBoundingClientRect().top;
    for (const row of el.querySelectorAll<HTMLElement>("[data-row]")) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > top) {
        this.anchor = { id: row.dataset.row!, top: rect.top - top };
        break;
      }
    }
  }

  restore() {
    const el = this.viewport;
    if (!el) return;
    if (this.following && innerWidth <= 640 && el.scrollHeight - el.clientHeight - el.scrollTop > 1) {
      el.scrollTop = el.scrollHeight;
      this.lastTop = el.scrollTop;
    }
    if (this.anchor && !this.following) {
      const row = el.querySelector<HTMLElement>(`[data-row="${CSS.escape(this.anchor.id)}"]`);
      if (row) {
        const shift = row.getBoundingClientRect().top - el.getBoundingClientRect().top - this.anchor.top;
        // 仅在虚拟行高度实际变化时校正，避免打断原生惯性滚动。
        if (Math.abs(shift) >= 1) el.scrollTop += shift;
      }
    }
    this.anchor = undefined;
  }

  latest() {
    this.following = true;
    this.unread = 0;
    this.anchor = undefined;
    if (this.viewport) {
      this.viewport.scrollTop = innerWidth <= 640 ? this.viewport.scrollHeight : 0;
      this.lastTop = this.viewport.scrollTop;
    }
    this.redraw();
  }

  range(rows: MsgDataT[]) {
    const el = this.viewport;
    if (rows.length <= 50) return { start: 0, end: rows.length, before: 0, after: 0 };
    const offsets = [0];
    let total = 0;
    for (const row of rows) {
      total += this.heights.get(row.id) ?? (row.kind === "image" || row.kind === "video" ? 280 : 110);
      offsets.push(total);
    }
    const height = el?.clientHeight || innerHeight;
    let top = this.following ? (innerWidth <= 640 ? total - height : 0) : el?.scrollTop ?? 0;
    if (this.anchor && !this.following) {
      const index = rows.findIndex(row => row.id === this.anchor!.id);
      if (index >= 0) top = offsets[index]! - this.anchor.top;
    }
    let start = 0;
    let end = rows.length;
    while (start < rows.length - 1 && offsets[start + 1]! < top - 2 * height) start++;
    while (end > start + 1 && offsets[end - 1]! > top + 3 * height) end--;
    return { start, end, before: offsets[start]!, after: total - offsets[end]! };
  }

  prune(ids: Set<string>) {
    for (const id of this.heights.keys()) if (!ids.has(id)) this.heights.delete(id);
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.measured.disconnect();
    this.viewport?.removeEventListener("scroll", this.scroll);
    this.viewport = undefined;
  }
}
