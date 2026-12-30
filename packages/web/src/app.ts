import { EdgePull } from "./controllers/edgePull.js";
import { renderSettings } from "./ui/settings.js";
import { PreviewGestures } from "./controllers/preview.js";
import { Timeline } from "./controllers/timeline.js";
import { positionMenu, renderMenu, type Menu } from "./ui/contextMenu.js";
import { UploadQueue, remember, forget, unfinished } from "./controllers/uploads.js";
import { html, unsafeCSS, LitElement, nothing } from "lit";
import { copyImage, copyToClipboard, pastedFiles, droppedImage } from "./clipboard.js";
import type { DeviceInfoT, MsgDataT } from "@filesyncex/protocol";
import { getDevice, saveDevice } from "./device.js";
import { WsClient } from "./ws.js";
import { grabVideoFrame } from "./videoCover.js";
import { runUpload } from "./uploadTask.js";
import { apiUploadMsgCover, fetchHealth, type UploadLimitsT } from "./api.js";
import { uploadMsgId } from "./msgid.js";
import type { Lang } from "./i18n.js";
import { loadLang, saveLang, dict } from "./i18n.js";
import prismTheme from "./prism-theme.css?inline";
import menuCss from "./styles/menu.css?inline";
import responsiveCss from "./styles/responsive.css?inline";
import appCss from "./app.css?inline";

import { fmtSize, ellipsizeFileName, fileKind, namePastedImage } from "./ui/helpers.js";
import { renderCode } from "./ui/highlight.js";
import { I_QR, I_SUN, I_MOON, I_PLUS, I_SEND, I_FILE, I_IMG, I_UP } from "./ui/icons.js";
import { renderMessages, renderNotice, renderLangBar, ctx, type UploadRec } from "./ui/messages.js";

const toastIcons = { success: "✓", error: "×", warning: "!", download: "↓", info: "i" };
type ToastKind = keyof typeof toastIcons;


export class FilesyncApp extends LitElement {
  static styles = [unsafeCSS(menuCss), unsafeCSS(appCss), unsafeCSS(responsiveCss), unsafeCSS(prismTheme)];

  static properties = {
    msgs: { state: true }, peers: { state: true }, self: { state: true },
    connState: { state: true }, notices: { state: true },
    text: { state: true }, codeMode: { state: true }, codeLang: { state: true }, codeText: { state: true },
    uploads: { state: true }, sheet: { state: true }, preview: { state: true }, nick: { state: true },
    httpUrl: { state: true }, lanIps: { state: true }, limits: { state: true }, appVer: { state: true }, theme: { state: true }, toasts: { state: true }, delBubble: { state: true }, langOpen: { state: true }, playingId: { state: true }, qrDataUrl: { state: true }, lang: { state: true },
  };

  msgs: MsgDataT[] = [];
  visibleCount = 80;
  private edgePull = new EdgePull();
  timeline = new Timeline(() => this.requestUpdate());
  private rowObserver = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.removedNodes) this.trackRow(node, false);
      for (const node of record.addedNodes) this.trackRow(node, true);
    }
  });
  private trackRow(node: Node, added: boolean): void {
    if (!(node instanceof HTMLElement)) return;
    if (node.matches("[data-row]")) {
      if (added) this.timeline.observe(node);
      else this.timeline.unobserve(node);
    }
    const selector = ".bubble, .file .name, .card.code pre";
    const content = node.matches(".bubble, .name, pre") ? node : node.querySelector(selector);
    if (!content) return;
    if (added) this.contentObserver.observe(content);
    else this.contentObserver.unobserve(content);
    // 异步高亮和字体加载也可能改变代码尺寸，外框大小此时可能保持不变。
    if (content instanceof HTMLPreElement && content.firstElementChild) {
      if (added) this.contentObserver.observe(content.firstElementChild);
      else this.contentObserver.unobserve(content.firstElementChild);
    }
  }
  private watchRows(): void {
    const list = this.shadowRoot?.querySelector(".list");
    if (!list) return;
    list.querySelectorAll("[data-row]").forEach(row => this.trackRow(row, true));
    this.rowObserver.observe(list, { childList: true, subtree: true });
  }
  expanded = new Set<string>();
  private contentObserver = new ResizeObserver(entries => {
    for (const { target } of entries) {
      const pre = target.closest("pre");
      if (pre) {
        pre.classList.toggle("fade-right", pre.scrollWidth > pre.clientWidth);
        pre.classList.toggle("fade-bottom", pre.scrollHeight > pre.clientHeight);
        continue;
      }
      if (target.classList.contains("name")) {
        // 两行放得下时让扩展名紧跟正文，超长时才单独为后缀留位置。
        target.classList.remove("clipped");
        if (target.scrollHeight > target.clientHeight + 1) target.classList.add("clipped");
        continue;
      }
      const button = target.nextElementSibling as HTMLButtonElement | null;
      if (button) button.hidden = !target.classList.contains("expanded") && target.scrollHeight <= target.clientHeight + 1;
    }
  });

  loadOlder(): void {
    this.timeline.following = false;
    this.timeline.capture();
    this.visibleCount += 80;
    this.requestUpdate();
  }

  toggleExpanded(id: string): void {
    if (!this.expanded.delete(id)) this.expanded.add(id);
    this.requestUpdate();
  }
  peers: DeviceInfoT[] = [];
  self: DeviceInfoT | null = null;
  /** WS 连接状态：connecting 连接中 / connected 正常 / disconnected 断开 */
  connState: "connecting" | "connected" | "disconnected" = "connecting";
  /** 服务器通知弹窗池：可同时存在多个通知（异常/维护/关闭/警告…），各自可关闭/重连 */
  notices: { id: number; level: string; message: string }[] = [];
  private noticeSeq = 0;
  text = "";
  codeMode = false;
  codeLang = "ts";
  codeText = "";
  uploads: UploadRec[] = [];
  playingId: string | null = null;
  sheet: "attach" | "progress" | "settings" | "qr" | null = null;
  preview: { kind: string; msg: MsgDataT } | null = null;
  private returnFocus?: HTMLElement;
  /** 视频首帧封面（canvas 取帧 dataURL，key=消息 id）；ui/messages.ts 渲染时读取 */
  videoCovers = new Map<string, string>();
  nick = "";
  httpUrl = location.origin;
  private healthRequest?: ReturnType<typeof fetchHealth>;
  /** 备选局域网地址（多网卡机器上首个地址未必可达，二维码面板列出备用） */
  lanIps: string[] = [];
  /** 服务器下发的上传限制（设置界面显示 + 上传前预检 + 失败分支判定；来自 /api/health） */
  limits: UploadLimitsT | null = null;
  /**
   * 已解码完成的缩略图 URL（图片 / 视频封面）。
   * 「占位卡 → 真实消息」切换时，真实缩略图往往还要解码一帧；用这个集合决定何时揭掉占位层，避免闪白。
   */
  readyThumbs = new Set<string>();

  /** 应用版本（来自 /api/health，默认与当前版本一致） */
  appVer = "unknown";
  qrDataUrl = "";
  theme: "light" | "dark" = "light";
  /** 提示弹窗池：可同时存在多个 toast，各自独立淡入/停留/上移淡出/移除（垂直堆叠） */
  toasts: { id: number; text: string; kind: ToastKind; leaving: boolean; show: boolean }[] = [];
  private toastSeq = 0;
  delBubble: Menu | null = null;
  private press?: { pointer: number; x: number; y: number; timer?: number };
  private suppressPressClick = false;
  /** 自定义语言下拉是否展开 */
  langOpen = false;
  /** 界面语言：zh 中文 / en 英文（localStorage 持久化） */
  lang: Lang = loadLang();

  private ws: WsClient | null = null;
  /** 翻译：按当前语言取词典（缺 key 回退中文） */
  t(key: string, vars?: Record<string, string>): string {
    return dict[this.lang][key]?.(vars) ?? dict.zh[key]?.(vars) ?? key;
  }

  /** 切换界面语言（持久化 + 触发重渲染） */
  setLang(l: Lang): void {
    if (this.lang === l) return;
    this.lang = l;
    saveLang(l);
  }

  constructor() {
    super();
    this.self = getDevice();
    this.nick = this.self.deviceName;
    this.theme = this.loadTheme();
    document.documentElement.dataset.theme = this.theme;
    this.classList.toggle("dark", this.theme === "dark");
  }

  /** 主题：localStorage 记录优先，首次跟随系统 prefers-color-scheme */
  private loadTheme(): "light" | "dark" {
    try {
      const saved = localStorage.getItem("fsex_theme");
      if (saved === "dark" || saved === "light") return saved;
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    } catch {
      return "light";
    }
  }

  private refreshHealth(): void {
    // 向服务器要真实局域网 IP（二维码/地址用真实地址，避免 127.0.0.1）
    const request = fetchHealth(true);
    this.healthRequest = request;
    void request.then((d) => {
      if (this.healthRequest !== request || !this.isConnected || !d) return;
      const address = (ip: string) => `${location.protocol}//${ip}${d.port ? `:${d.port}` : ""}`;
      const lanIp = d.lanIp && d.lanIp !== "127.0.0.1" ? d.lanIp : undefined;
      const url = lanIp ? address(lanIp) : location.origin;
      this.lanIps = lanIp ? (d.lanIps ?? []).filter(ip => ip !== lanIp).map(address) : [];
      if (url !== this.httpUrl) {
        this.httpUrl = url;
        this.qrDataUrl = "";
      }
      if (d.version) this.appVer = d.version;
      if (d.limits) this.limits = d.limits;
      if (this.sheet === "qr") this.openQr();
    });
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("popstate", this.onPreviewHistory);
    void this.updateComplete.then(() => { if (this.isConnected) this.watchRows(); });
    this.ws = new WsClient(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`, {
      onConnecting: () => { this.connState = "connecting"; },
      onOpen: () => {
        if (this.self) this.ws?.send({ type: "hello", device: this.self });
      },
      onReady: (wasReconnecting) => {
        this.refreshHealth();
        this.connState = "connected";
        this.notices = this.notices.filter((n) => n.level !== "shutdown" && n.level !== "maintenance" && n.level !== "disconnected" && n.level !== "reconnecting");
        if (wasReconnecting) this.flash(this.t("reconnect_success"), "success");
      },
      onExpired: count => this.flash(this.t("send_expired", { n: String(count) }), "warning"),
      onClose: () => { this.connState = "disconnected"; },
      onRetry: (remaining) => {
        this.dismissNoticeLevel("reconnecting");
        this.showNotice("reconnecting", this.t("notice_reconnect_left", { n: String(remaining) }));
      },
      onExhausted: () => {
        this.dismissNoticeLevel("reconnecting");
        this.showNotice("disconnected", this.t("notice_retry"));
      },
      onNotice: (level, message) => {
        this.showNotice(level, message);
        if (level === "maintenance" || level === "shutdown") {
          this.ws?.close();
          this.connState = "disconnected";
        }
      },
      onDelivery: (id, state) => {
        if (state === "sent" || state === "expired") {
          this.delivery.delete(id);
          this.msgs = this.msgs.filter(msg => msg.id !== id);
        } else this.delivery.set(id, state);
        this.requestUpdate();
      },
      onWelcome: (_s, msgs, peers, reset, generation) => {
        if (reset) {
          for (const rec of this.uploads) this.queue.stop(rec);
          this.uploads = [];
          this.visibleCount = 80;
        }
        this.closeDelBubble();
        const ids = new Set(msgs.map(msg => msg.id));
        const pending = new Set(this.uploads.filter(rec => !rec.realId && !ids.has(rec.msgId ?? "")).map(rec => rec.key));
        const drafts = this.ws?.pendingMessages(_s) ?? [];
        const queued = new Set(drafts.map(msg => msg.id));
        for (const id of this.delivery.keys()) if (!queued.has(id)) this.delivery.delete(id);
        this.msgs = [...msgs, ...this.msgs.filter(msg => pending.has(msg.id)), ...drafts];
        for (const rec of this.uploads) {
          if (!pending.has(rec.key)) { this.queue.stop(rec); forget(rec); }
        }
        this.uploads = this.uploads.filter(rec => pending.has(rec.key));
        this.generation = generation;
        const existing = new Set(this.uploads.map(rec => rec.msgId));
        const restored = unfinished(generation, ids)
          .filter(task => !existing.has(task.msgId))
          .map(task => ({ ...task, key: "upload-" + task.msgId, paused: true, pct: 0 }));
        this.addTasks(restored);
        for (const rec of this.uploads) {
          remember(rec, generation);
          if (rec.fail && rec.file && !rec.paused) this.retryUpload(rec);
        }
        this.peers = peers;
        // 离线期间删除的媒体只会从快照中消失，关闭时只回退一次预览记录。
        const previewId = this.preview?.msg.id;
        if (previewId && (reset || !this.msgs.some(msg => msg.id === previewId))) {
          this.closePreview();
        } else if (!this.preview && history.state?.filesyncPreview) this.onPreviewHistory();
        if (reset || this.timeline.following) this.scrollToLatest();
      },
      onAdd: (msg) => { this.promote(msg); },
      onUpdate: (msg) => { this.msgs = this.msgs.map((m) => (m.id === msg.id ? msg : m)); },
      onDel: (id) => {
        if (this.delBubble?.id === id) this.closeDelBubble();
        if (this.preview?.msg.id === id) this.closePreview();
        this.msgs = this.msgs.filter(m => m.id !== id);
      },
      onPeers: (peers) => { this.peers = peers; },
      onRenamed: (device) => {
        if (this.self && device.deviceId === this.self.deviceId) { this.self = { ...device }; this.nick = device.deviceName; }
        this.peers = this.peers.map((p) => (p.deviceId === device.deviceId ? device : p));
      },
    }, 3);
    this.ws.connect();
    window.addEventListener("online", this.online);
    window.addEventListener("resize", this.onResize);
    window.addEventListener("click", this.onDocClick);
    this.addEventListener("touchstart", this.edgePull.start, { passive: true });
    this.addEventListener("touchmove", this.edgePull.move, { passive: true });
    this.addEventListener("touchend", this.edgePull.release);
    this.addEventListener("touchcancel", this.edgePull.release);
    this.addEventListener("wheel", this.onHostWheel, { passive: false });
    window.addEventListener("pointermove", this.onPressMove, { passive: true });
    window.addEventListener("pointerup", this.cancelPress);
    window.addEventListener("pointercancel", this.cancelPress);
    this.addEventListener("click", this.guardPressClick, true);
    // ESC：关闭预览 / 设置·二维码弹层 / 代码模式
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("paste", this.onPaste);
    // 代码模式失焦关闭：点击或焦点跑到代码编辑器外时退出代码模式
    document.addEventListener("pointerdown", this.onPointerDown, true);
    document.addEventListener("focusin", this.onFocusIn, true);
  }
  disconnectedCallback(): void {
    window.removeEventListener("popstate", this.onPreviewHistory);
    window.removeEventListener("resize", this.onResize);
    window.removeEventListener("click", this.onDocClick);
    this.removeEventListener("touchstart", this.edgePull.start);
    this.removeEventListener("touchmove", this.edgePull.move);
    this.removeEventListener("touchend", this.edgePull.release);
    this.removeEventListener("touchcancel", this.edgePull.release);
    this.edgePull.release();
    this.removeEventListener("wheel", this.onHostWheel);
    window.removeEventListener("pointermove", this.onPressMove);
    window.removeEventListener("pointerup", this.cancelPress);
    window.removeEventListener("pointercancel", this.cancelPress);
    this.removeEventListener("click", this.guardPressClick, true);
    this.cancelPress();
    this.closeDelBubble();
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("paste", this.onPaste);
    document.removeEventListener("pointerdown", this.onPointerDown, true);
    document.removeEventListener("focusin", this.onFocusIn, true);
    this.contentObserver.disconnect();
    this.rowObserver.disconnect();
    this.timeline.dispose();
    window.removeEventListener("online", this.online);
    for (const rec of this.uploads) this.queue.stop(rec);
    this.ws?.dispose();
    this.videoCovers.clear();
    this.readyThumbs.clear();
    this.player?.dispose();
    this.gestures.reset();
    super.disconnectedCallback();
  }
  private onResize = (): void => {
    this.edgePull.release();
    this.cancelPress();
    this.closeDelBubble();
    this.requestUpdate();
  };
  /** ESC：依次关闭预览 → 设置/二维码弹层 → 代码模式 */
  private onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return;
    if (this.delBubble) { this.closeDelBubble(); return; }
    if (this.preview) { this.closePreview(); return; }
    if (this.sheet) { this.sheet = null; return; }
    if (this.codeMode) { this.codeMode = false; return; }
  };
  /** 代码模式失焦关闭：点击代码编辑器外任意区域则退出代码模式 */
  private onPointerDown = (e: PointerEvent): void => {
    this.startPress(e);
    if (!this.codeMode) return;
    const target = (e.composedPath()[0] ?? e.target) as Node;
    // 代码编辑器 / 语言栏 / 发送按钮 / 代码模式开关（.bracebtn）都视为代码模式内部，不关闭
    const el = target instanceof Element ? target : null;
    if (el?.closest(".code-editor, .lang-bar, .send, .sendbtn, .bracebtn")) return;
    this.codeMode = false;
  };
  /** 代码模式失焦关闭：焦点（Tab/点击可聚焦元素）跑到代码编辑器外则退出 */
  private onFocusIn = (e: FocusEvent): void => {
    if (!this.codeMode) return;
    const target = (e.composedPath()[0] ?? e.target) as Node;
    const el = target instanceof Element ? target : null;
    if (this.langOpen && !el?.closest(".lang-bar")) this.langOpen = false;
    if (el?.closest(".code-editor, .lang-bar, .send, .sendbtn, .bracebtn")) return;
    this.codeMode = false;
  };
  /** 全局滚轮：弹层/预览打开时不劫持；否则把滚轮统一转发到当前滚动容器 */
  private onHostWheel = (e: WheelEvent): void => {
    if (e.ctrlKey || e.defaultPrevented || this.sheet || this.preview) return;
    if (this.codeMode && window.innerWidth <= 640) return; // 移动端代码模式屏蔽主界面滚轮
    const scroller = this.shadowRoot?.querySelector<HTMLElement>(window.innerWidth <= 640 ? ".list" : ".container");
    if (!scroller) return;
    // 宿主收到的 target 是自定义元素本身，按真实路径保留编辑器与列表的原生滚动。
    if (!e.composedPath().includes(scroller) && scroller.scrollHeight > scroller.clientHeight) {
      scroller.scrollTop += e.deltaY;
      e.preventDefault();
    }
  };

  private scrollToLatest(): void {
    this.timeline.latest();
  }

  /* ---------- 发送 ---------- */
  delivery = new Map<string, "sending" | "failed">();
  retryMessage(id: string): void { this.ws?.retryMessage(id); }

  private sendDraft(msg: Pick<MsgDataT, "kind" | "text" | "code">): void {
    if (!this.self || !this.ws) return;
    const id = uploadMsgId();
    this.msgs = [...this.msgs, { ...msg, sender: this.self, id, ts: Date.now() }];
    this.ws.send({ type: "send", id, msg });
    this.scrollToLatest();
  }

  private onComposerKeyDown(e: KeyboardEvent): void {
    // 部分移动端输入法在选词结束时只保留 keyCode 229。
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || e.repeat) return;
    const code = e.currentTarget instanceof HTMLTextAreaElement;
    if (code && !e.ctrlKey) return;
    e.preventDefault();
    if (!this.debounceKey("send", 600)) return;
    if (code) this.sendCode();
    else this.sendText();
  }

  private sendText(): void {
    const t = this.text.trim();
    if (!t || !this.self) return;
    this.sendDraft({ kind: "text", text: t });
    this.text = "";
  }
  private sendCode(): void {
    const c = this.codeText.trim();
    if (!c || !this.self) return;
    this.sendDraft({ kind: "code", code: { lang: this.codeLang, content: c } });
    this.codeText = "";
    this.codeMode = false; // 发送后自动退出代码模式，变回普通输入
  }
  private deleteMsg(id: string): void { this.ws?.send({ type: "del", id }); this.flash(this.t("msg_deleted"), "success"); }

  private startPress(event: PointerEvent): void {
    this.cancelPress();
    if (!event.isPrimary || event.button !== 0) return;
    this.suppressPressClick = false;
    if (window.innerWidth > 640 || this.sheet || this.preview) return;
    const target = event.composedPath()[0];
    if (!(target instanceof Element)) return;
    const row = target.closest<HTMLElement>(".msg[data-id]");
    if (this.delBubble) {
      if (row && this.delBubble.menu) this.press = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
      return;
    }
    if (target.closest(".retry-send, .expand")) return;
    if (!row || row.getRootNode() !== this.shadowRoot) return;
    const id = row.dataset.id;
    if (id && this.delivery.has(id)) return;
    const timer = window.setTimeout(() => {
      const message = this.msgs.find(item => item.id === id);
      if (!message || !row.isConnected || row.dataset.id !== id) return;
      this.suppressPressClick = true;
      const link = target.closest<HTMLAnchorElement>(".bubble-link")?.getAttribute("href") ?? undefined;
      this.openDelBubble(message, row, true, link, event.clientX, event.clientY);
      navigator.vibrate?.(12);
    }, 500);
    this.press = { pointer: event.pointerId, x: event.clientX, y: event.clientY, timer };
  }

  private onPressMove = (event: PointerEvent): void => {
    const press = this.press;
    if (!press || event.pointerId !== press.pointer) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < 5) return;
    this.cancelPress();
    if (this.delBubble?.menu) {
      this.suppressPressClick = true;
      this.closeDelBubble();
    }
  };

  private cancelPress = (): void => {
    clearTimeout(this.press?.timer);
    this.press = undefined;
  };

  /** 捕获阶段拦截长按松手派发的 click，下一次按下立即恢复操作。 */
  private guardPressClick = (event: MouseEvent): void => {
    if (this.suppressPressClick && event.detail > 0) {
      this.suppressPressClick = false;
    } else if (this.delBubble && event.composedPath().some(el => el instanceof Element && el.matches(".msg"))) {
      this.closeDelBubble();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  private openDelBubble(message: MsgDataT, row: HTMLElement, menu: boolean, link: string | undefined, x: number, y: number): void {
    const rect = row.getBoundingClientRect();
    this.delBubble = positionMenu(message, rect, menu, link, x, y, this.playingId === message.id);
  }

  private menuAction(action: string): void {
    const menu = this.delBubble;
    const message = this.msgs.find(item => item.id === menu?.id);
    if (!menu || !message) return this.closeDelBubble();
    if (action === "delete") {
      const row = this.shadowRoot?.querySelector<HTMLElement>(".msg.del-selected");
      if (row) this.openDelBubble(message, row, false, undefined, menu.x + menu.arrow, menu.y);
      return;
    }
    this.closeDelBubble();
    switch (action) {
      case "confirm": this.deleteMsg(message.id); break;
      case "copy": this.copyText(message.text ?? ""); break;
      case "copy_code": this.copyCode(message); break;
      case "copy_name": this.copyText(message.file?.name ?? ""); break;
      case "copy_link": if (menu.link) this.copyText(menu.link); break;
      case "open_link": if (menu.link) window.open(menu.link, "_blank", "noopener"); break;
      case "copy_image":
        void copyImage(message.file!.url!).then(ok => this.flash(this.t(ok ? "image_copied" : "image_fallback"), ok ? "success" : "warning"));
        break;
      case "play": case "stop_audio": this.toggleAudio(message); break;
      case "preview": case "view": this.openPreview(message.kind, message); break;
      case "download": this.download(message); break;
    }
  }

  private closeDelBubble(): void {
    this.delBubble = null;
  }

  private player?: import("./controllers/audio.js").AudioController;
  private async audio() {
    const { AudioController } = await import("./controllers/audio.js");
    return this.player ??= new AudioController(this, () => this.flash(this.t("audio_failed"), "error"));
  }
  private toggleAudio(message: MsgDataT): void {
    void this.audio().then(player => player.toggleAudio(message));
  }
  private seekAudio(message: MsgDataT, event: MouseEvent): void {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    void this.audio().then(player => player.seekAudio(message, ratio));
  }
  /** 昵称规则：仅大小写字母/下划线/数字，最长 10 位 */
  private static readonly NICK_RE = /^[A-Za-z0-9_]{1,10}$/;
  rename(): void {
    const n = this.nick.trim();
    if (!n) return;
    if (!FilesyncApp.NICK_RE.test(n)) {
      this.flash(this.t("nick_invalid"), "warning");
      return;
    }
    this.ws?.send({ type: "rename", name: n });
    if (this.self) { const d = { ...this.self, deviceName: n }; this.self = d; saveDevice(d); }
    this.flash(this.t("nick_saved"), "success");
    // 注意：这里**不再关闭设置面板** —— 用户回车改名后应留在设置界面（此前 sheet=null 导致回车即关闭）
  }
  private toggleTheme(): void {
    this.theme = this.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = this.theme;
    this.classList.toggle("dark", this.theme === "dark");
    try { localStorage.setItem("fsex_theme", this.theme); } catch { /* noop */ }
  }
  /** 打开二维码弹层并生成真实二维码 */
  private openQr(): void {
    this.sheet = "qr";
    if (this.qrDataUrl) return;
    const address = this.httpUrl;
    void import("qrcode").then(({ default: QRCode }) => QRCode.toDataURL(address, { width: 180, margin: 1, color: { dark: "#1a1a1a", light: "#ffffff" } }))
      .then(url => { if (address === this.httpUrl) this.qrDataUrl = url; })
      .catch(() => { if (address === this.httpUrl && this.sheet === "qr") this.flash(this.t("qr_failed"), "error"); });
  }

  /* ---------- 上传 ---------- */
  private generation = "";
  private queue = new UploadQueue((rec, signal) => this.executeUpload(rec, signal));
  private online = (): void => {
    if (!this.ws?.connected) this.ws?.forceReconnect();
    else for (const rec of this.uploads) if (rec.fail && rec.file && !rec.paused) this.retryUpload(rec);
  };

  private addTasks(tasks: UploadRec[]): void {
    const sender = this.self;
    if (!sender || !tasks.length) return;
    const placeholders = tasks.map((rec): MsgDataT => ({
      id: rec.key, kind: rec.kind as MsgDataT["kind"], sender, ts: Date.now(),
      file: { name: rec.name, size: rec.size },
    }));
    this.uploads = this.uploads.concat(tasks);
    this.msgs = this.msgs.concat(placeholders);
  }

  private handleFiles(files: FileList | File[] | null): void {
    if (!files || !this.self) return;
    const tasks: UploadRec[] = [];
    const resumable = this.uploads.filter(item => !item.file && !item.realId);
    for (const file of Array.from(files)) {
      const restored = resumable.find(item => !item.file && item.name === file.name &&
        item.size === file.size && item.modified === file.lastModified);
      if (restored) {
        restored.file = file;
        this.retryUpload(restored);
        continue;
      }
      const msgId = uploadMsgId();
      const rec: UploadRec = { key: "upload-" + msgId, msgId, name: file.name, size: file.size,
        kind: fileKind(file.name, file.type), file, pct: 0 };
      tasks.push(rec);
      remember(rec, this.generation);
      this.queue.schedule(rec);
    }
    this.addTasks(tasks);
    this.scrollToLatest();
  }

  private async executeUpload(rec: UploadRec, signal: AbortSignal): Promise<void> {
    if (!rec.file) return;
    try {
      const result = await runUpload(rec, rec.file, () => this.requestUpdate(), signal,
        () => remember(rec, this.generation));
      this.finishUpload(rec, result.msg);
    } catch (error) {
      if (signal.aborted || rec.realId || !this.uploads.includes(rec)) return;
      if (error instanceof Error && error.message.startsWith("文件过大")) {
        this.cancelUpload(rec);
        this.flash(error.message, "error");
        return;
      }
      rec.fail = true;
      rec.phase = undefined;
      this.requestUpdate();
      if (error instanceof DOMException && ["NotReadableError", "NotFoundError", "SecurityError", "NotAllowedError"].includes(error.name)) {
        rec.modified = rec.file.lastModified;
        rec.file = undefined;
        this.flash(this.t("upload_unreadable", { name: rec.name }), "error");
        return;
      }
      const reason = error instanceof Error ? error.message : "";
      this.flash(this.t("upload_interrupted", { name: rec.name, reason }), "error");
    }
  }

  private pauseUpload(rec: UploadRec): void {
    this.queue.stop(rec);
    this.requestUpdate();
  }

  private cancelUpload(rec: UploadRec): void {
    this.queue.stop(rec);
    forget(rec);
    this.uploads = this.uploads.filter(item => item !== rec);
    this.msgs = this.msgs.filter(item => item.id !== rec.key);
    if (rec.uploadId && rec.msgId) {
      const url = `/api/upload/${encodeURIComponent(rec.uploadId)}?msgId=${encodeURIComponent(rec.msgId)}`;
      void fetch(url, { method: "DELETE" }).catch(() => undefined); // 离线时由服务器清理过期分片
    }
  }

  private retryUpload(rec: UploadRec): void {
    if (!rec.paused && !rec.fail) return;
    if (!rec.file) {
      const picker = document.createElement("input");
      picker.type = "file";
      picker.onchange = () => {
        const file = picker.files?.[0];
        if (!file || !this.uploads.includes(rec)) return;
        if (rec.fail && file.name === rec.name && (file.size !== rec.size || file.lastModified !== rec.modified)) {
          // 读取失败后重新选中的文件已变化，按新文件上传，避免沿用旧分片。
          this.cancelUpload(rec);
          this.handleFiles([file]);
          return;
        }
        if (file.name !== rec.name || file.size !== rec.size || file.lastModified !== rec.modified) {
          this.flash(this.t("wrong_file"), "warning");
          return;
        }
        rec.file = file;
        this.retryUpload(rec);
      };
      picker.click();
      return;
    }
    rec.pct = 0;
    rec.sent = undefined;
    this.queue.schedule(rec);
    this.requestUpdate();
  }

  private onPaste = (event: ClipboardEvent): void => {
    const data = event.clipboardData;
    if (!data || event.defaultPrevented || this.codeMode || this.sheet || this.preview || this.delBubble) return;
    const target = event.composedPath()[0];
    if (target instanceof Element && target.closest("dialog, textarea, input:not(.input), [contenteditable]")) return;

    const files = pastedFiles(data);
    if (!files.length) {
      if (data.types.includes("Files")) this.flash(this.t("empty_paste"), "warning");
      return;
    }
    event.preventDefault();
    const now = new Date();
    const names = new Set<string>();
    for (const msg of this.msgs) if (msg.file?.name) names.add(msg.file.name);
    this.handleFiles(files.map(file => namePastedImage(file, now, names)));
  };

  private async onDrop(e: DragEvent): Promise<void> {
    e.preventDefault();
    const data = e.dataTransfer;
    if (!data) return;
    if (data.files.length) return this.handleFiles(data.files);
    try {
      const file = await droppedImage(data);
      if (file) this.handleFiles([file]);
    } catch { this.flash(this.t("upload_fail", { name: this.t("ft_image") }), "error"); }
  }

  private uploadHeights = new Map<string, number>();

  private animateCompletedUploads(): void {
    for (const [id, height] of this.uploadHeights) {
      const card = this.shadowRoot?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"] .card`);
      if (!card) continue;
      card.animate([{ height: height + "px" }, { height: card.clientHeight + "px" }], { duration: 220, easing: "ease-out" });
      card.classList.add("upload-complete");
      window.setTimeout(() => card.classList.remove("upload-complete"), 300);
    }
    this.uploadHeights.clear();
  }

  /**
   * 把一条真实消息并入消息列表（**唯一入口**）。
   *
   * 本机上传的文件有两条到达路径，且顺序不确定：
   *   ① WS 广播（服务端在 `complete` 里先广播再回 HTTP 响应）；
   *   ② HTTP 响应的 `res.msg`。
   * 谁先到都要收敛到「占位卡原地变成真实消息」这一个结果，否则就会**同一条消息插两次**（现象：上传一个文件出现两条相同消息，
   * 刷新后只剩一条 —— 因为第二条只存在于内存）。
   *
   * 因此判定占位卡的依据取「真实消息 id」在两条路径上都能用：`realId === msg.id`（响应先到时会记下），
   * 或占位卡 id 恰好是 `upload-<msg.id>`（上传前预先生成的 id，服务端会沿用）。
   */
  private promote(msg: MsgDataT): void {
    const rec = this.uploads.find((u) => u.realId === msg.id || u.key === "upload-" + msg.id);
    if (rec) {
      // 认领到占位卡：**立刻**把消息 id 换成真实 id（同一帧内，消息列表与上传记录同步改），
      // 再进入「揭层」状态（占位外观保留到缩略图解码完成）。
      // 不能把换 id 留到定时器里做：占位卡可能先被收尾（记录被移除），那时再找就找不到了，
      // 消息会永远带着 `upload-` 前缀的 id，渲染时又被当成占位卡 —— 表现为「消息卡在 0% / 占位」。
      const placeholderKey = this.msgs.some((m) => m.id === rec.key) ? rec.key : null;
      if (placeholderKey && !rec.settling && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const card = this.shadowRoot?.querySelector<HTMLElement>(`[data-row="${CSS.escape(placeholderKey)}"] .upload-ph`);
        if (card) this.uploadHeights.set(msg.id, card.clientHeight);
      }
      if (placeholderKey) this.msgs = this.msgs.map((m) => (m.id === placeholderKey ? { ...msg, ts: m.ts, sender: m.sender } : m));
      else if (!this.msgs.some((m) => m.id === msg.id)) this.msgs = [...this.msgs, msg];
      // 先记下身份再改 key：两条到达路径都靠 realId 认领，不能出现「key 已改但 realId 还没记」的窗口
      rec.realId = msg.id;
      rec.key = msg.id;
      forget(rec);
      this.settleUpload(rec, msg);
      return;
    }
    // 没有对应占位卡：直接追加（别的设备发的消息，或本机上传但占位卡已收尾）
    if (this.msgs.some(m => m.id === msg.id)) return;
    if (!this.timeline.following) {
      this.timeline.unread++;
      this.visibleCount++;
    }
    this.msgs = [...this.msgs, msg];
  }

  private finishUpload(rec: UploadRec, msg?: MsgDataT): void {
    if (!msg || rec.realId || !this.uploads.includes(rec)) return;
    rec.realId = msg.id;
    forget(rec);
    if (this.msgs.some(item => item.id === msg.id)) {
      this.msgs = this.msgs.filter(item => item.id !== rec.key);
      this.uploads = this.uploads.filter(item => item !== rec);
      return;
    }
    this.promote(msg);
  }

  /** 记账：标记「不再展示占位外观」，然后等缩略图解码（或兜底超时）后从上传队列移除 */
  private settleUpload(rec: UploadRec, msg: MsgDataT): void {
    rec.settling = true;
    rec.phase = undefined;
    rec.realId = msg.id;
    this.uploads = [...this.uploads];
    const url = msg.kind === "image" ? (msg.file?.url ?? "") : msg.kind === "video" ? (msg.file?.cover ?? "") : "";
    if (!url) {
      // 音频/普通文件没有缩略图要等，直接揭层（渲染结构本来就与真实卡片一致）
      rec.thumbUrl = "";
      setTimeout(() => this.markThumbReady(""), 340);
      return;
    }
    rec.thumbUrl = url;
    // 兜底：图片解码失败 / 网速极慢时不能一直挂着占位卡
    window.setTimeout(() => this.markThumbReady(url), 3000);
  }

  /**
   * 缩略图解码完成（img onload/onerror，兜底定时器也会调用）→ 揭掉占位层并收掉对应的上传记录。
   *
   * 只收「等的就是这张图」的记录（`thumbUrl` 相同）或没有图可等的（`thumbUrl === ""`）——
   * 否则另一个上传的图片 onload 可能把还在揭层的记录一起收掉，那条消息就会失去占位外观的依据。
   */
  private markThumbReady(url: string): void {
    if (url && !this.readyThumbs.has(url) && this.msgs.some(msg => msg.file?.url === url || msg.file?.cover === url)) {
      this.readyThumbs.add(url);
      this.requestUpdate();
    }
    const remaining = this.uploads.filter(u => !u.settling || (u.thumbUrl ?? "") !== url);
    if (remaining.length !== this.uploads.length) this.uploads = remaining;
  }

  /* ---------- 预览 ---------- */
  private gestures = new PreviewGestures(this);
  private openPreview(kind: string, msg: MsgDataT): void {
    if (this.delBubble) { this.closeDelBubble(); return; }
    this.gestures.reset();
    const media = kind === "image" || kind === "video";
    if (media && matchMedia("(max-width: 640px), (pointer: coarse)").matches && !history.state?.filesyncPreview) {
      history.pushState({ ...history.state, filesyncPreview: msg.id }, "");
    }
    this.preview = { kind, msg };
    // 视频：在用户点击手势内立即播放（autoplay 属性会被浏览器自动播放策略拦截，导致无声音）
    if (kind === "video") {
      void this.updateComplete.then(() => {
        const v = this.shadowRoot?.querySelector<HTMLVideoElement>(".viewer video.ph");
        if (v) {
          // 有声音播放：若被策略拦截则退化静音播放，用户可手动取消静音
          void v.play().catch(() => {
            if (!v.isConnected) return;
            v.muted = true;
            void v.play().catch(() => { /* 忽略 */ });
          });
        }
      });
    }
  }
  private onPreviewHistory = (): void => {
    const id = history.state?.filesyncPreview;
    if (id) {
      // 刷新或浏览器前进到预览记录时恢复对应媒体。
      const msg = this.msgs.find(item => item.id === id);
      if (msg && (msg.kind === "image" || msg.kind === "video")) this.openPreview(msg.kind, msg);
      else history.back();
    } else if (this.preview?.kind === "image" || this.preview?.kind === "video") {
      this.closePreview();
    }
  };

  private closePreview(): void {
    const id = this.preview?.msg.id;
    this.shadowRoot?.querySelector<HTMLVideoElement>(".viewer video")?.pause();
    this.gestures.reset();
    this.preview = null;
    // 手动关闭时退掉预览记录。系统返回触发 popstate 时已退回列表。
    if (id && history.state?.filesyncPreview === id) history.back();
  }
  /** 视频首帧封面：loadeddata 后 canvas 取帧转 dataURL，替换 video 为 img（移动端/iOS 不依赖 video 自动显示首帧） */
  private async captureVideoCover(m: MsgDataT): Promise<void> {
    if (this.videoCovers.has(m.id)) return;
    const v = this.shadowRoot?.querySelector<HTMLVideoElement>(`.msg[data-id="${m.id}"] .card.video video`);
    if (!v || !v.videoWidth || !v.videoHeight) return;
    try {
      // seek 强制解码一帧再取（loadeddata 直接 drawImage 可能黑帧）
      const canvas = await grabVideoFrame(v);
      if (!canvas || !this.isConnected || !this.msgs.some(item => item.id === m.id)) return;
      this.videoCovers.set(m.id, canvas.toDataURL("image/jpeg", 0.72));
      this.requestUpdate();
      // 反向上传服务器封面（本地取帧结果持久化，跨设备共享）；服务器已有封面则不覆盖（409 忽略）
      if (!m.file?.cover) {
        const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.7));
        if (blob) void apiUploadMsgCover(m.id, blob);
      }
    } catch {
      /* 取帧受限（编码/跨域）时保持 video 原样 */
    }
  }
  protected willUpdate(): void {
    this.timeline.capture();
    if (!this.codeMode) this.langOpen = false;
    // 在背景变为 inert 之前记下打开弹窗的控件。
    if (this.sheet || this.preview) {
      const active = this.shadowRoot?.activeElement;
      if (active instanceof HTMLElement && active.closest(".container")) this.returnFocus = active;
    }
  }
  protected updated(changedProperties: Map<PropertyKey, unknown>): void {
    super.updated(changedProperties);
    if (changedProperties.has("msgs")) this.animateCompletedUploads();
    this.timeline.bind(this.shadowRoot!);
    this.timeline.restore();
    if (changedProperties.has("sheet") || changedProperties.has("preview")) {
      if (this.preview || this.sheet) {
        const close = this.preview ? ".viewer .close" : ".panel .ptitle";
        this.shadowRoot?.querySelector<HTMLElement>(close)?.focus({ preventScroll: true });
      } else {
        this.returnFocus?.focus({ preventScroll: true });
        this.returnFocus = undefined;
      }
    }
    if (changedProperties.has("msgs")) {
      const ids = new Set(this.msgs.map(msg => msg.id));
      this.timeline.prune(ids);
      for (const id of this.expanded) if (!ids.has(id)) this.expanded.delete(id);
      const urls = new Set(this.msgs.flatMap(msg => [msg.file?.cover, msg.file?.url]));
      for (const key of this.videoCovers.keys()) if (!ids.has(key)) this.videoCovers.delete(key);
      for (const key of this.readyThumbs) if (!urls.has(key) && !this.uploads.some(rec => rec.thumbUrl === key)) this.readyThumbs.delete(key);
      if (this.player?.audioMsgId && !ids.has(this.player.audioMsgId)) this.player.dispose();
    }
    this.gestures.bind();
  }
  private previewAction(button: HTMLElement): void {
    const p = this.preview;
    if (!p) return;
    if (p.kind === "code") {
      this.copyCode(p.msg, button);
    } else {
      this.download(p.msg, button);
    }
  }
  private download(msg: MsgDataT, button?: HTMLElement): void {
      // 真正下载：临时 <a download> 触发浏览器下载（与消息列表下载按钮一致）
      const f = msg.file;
      if (f?.url) {
        const a = document.createElement("a");
        a.href = f.url;
        a.download = f.name ?? "";
        document.body.appendChild(a);
        a.click();
        a.remove();
        this.downloadRequested(button);
      } else {
        this.flash(this.t("no_download"), "error");
      }
  }
  /** 按钮防抖（leading）：首次点击立即执行，wait 毫秒内重复点击直接忽略（防连点重复触发） */
  private clickGuard = new Map<string, number>();
  debounceKey(key: string, wait: number): boolean {
    const now = Date.now();
    const last = this.clickGuard.get(key) ?? 0;
    if (now - last < wait) return false;
    if (this.clickGuard.size > 1000) {
      for (const [k, t] of this.clickGuard) if (now - t > 30000) this.clickGuard.delete(k);
    }
    this.clickGuard.set(key, now);
    return true;
  }
  /** 点击文档其它区域时关闭语言下拉 */
  private onDocClick = (): void => { if (this.langOpen) this.langOpen = false; };
  private flash(t: string, kind: ToastKind = "info"): void {
    if (this.toasts.some(toast => toast.text === t && !toast.leaving)) return;
    const id = ++this.toastSeq;
    this.toasts = [...this.toasts.filter(toast => toast.text !== t).slice(-2), { id, kind, text: t, leaving: false, show: false }];
    // 下一帧加 show → CSS transition 淡入（若首次渲染即 show 会没有淡入效果）
    requestAnimationFrame(() => {
      this.toasts = this.toasts.map((x) => (x.id === id ? { ...x, show: true } : x));
    });
    // 停留 2000ms 后开始上移淡出
    window.setTimeout(() => {
      this.toasts = this.toasts.map((x) => (x.id === id ? { ...x, leaving: true } : x));
    }, 2000);
    // 上移淡出动画（0.4s）完成后移除
    window.setTimeout(() => {
      this.toasts = this.toasts.filter((x) => x.id !== id);
    }, 2500);
  }

  /* ---------- 服务器通知（异常/维护/关闭） ---------- */
  private noticeLevelLabel(level: string): string {
    switch (level) {
      case "shutdown":
      case "maintenance": return this.t("notice_maintenance"); // 服务器主动关闭/维护 → 统一「服务器维护中」
      case "disconnected": return this.t("notice_disconnected");
      case "reconnecting": return this.t("notice_reconnecting");
      case "error": return this.t("notice_error");
      case "warn": return this.t("notice_warn");
      default: return this.t("notice_info");
    }
  }
  private showNotice(level: string, message: string): void {
    // 掉线类通知（服务器主动关闭/维护/客户端断开）内容统一为操作提示，标题由 level 决定
    const dropped = level === "shutdown" || level === "maintenance" || level === "disconnected";
    if (dropped) message = this.t("notice_retry");
    // 通知弹窗池：每次追加一个独立弹窗（可多个并存），各自可关闭/重连；
    // 去重：同 level 且同 message 的通知已存在时不重复弹（避免掉线通知刷屏）
    if (this.notices.some((n) => n.level === level && n.message === message)) return;
    this.notices = [...this.notices, { id: ++this.noticeSeq, level, message }];
  }
  private dismissNotice(id: number): void {
    this.notices = this.notices.filter((n) => n.id !== id);
  }
  private confirmReconnectAt = 0;
  private confirmNotice(id: number): void {
    // 防抖：确认按钮快速连点只触发一次重连
    const now = Date.now();
    if (now - this.confirmReconnectAt < 3000) return;
    this.confirmReconnectAt = now;
    const n = this.notices.find((x) => x.id === id);
    if (!n) return;
    this.dismissNotice(id);
    this.connState = "connecting";
    this.ws?.forceReconnect();
  }

  /* ---------- 断线自动重连（最多 3 次） ---------- */
  /** 按 level 移除通知 */
  private dismissNoticeLevel(level: string): void {
    this.notices = this.notices.filter((n) => n.level !== level);
  }


  private feedbackTimers = new WeakMap<HTMLElement, number>();
  private showFeedback(button?: HTMLElement): void {
    if (!button?.isConnected) return;
    clearTimeout(this.feedbackTimers.get(button));
    button.classList.add("confirmed");
    this.feedbackTimers.set(button, window.setTimeout(() => {
      button.classList.remove("confirmed");
      this.feedbackTimers.delete(button);
    }, 1500));
  }
  downloadRequested(button?: HTMLElement): void {
    this.showFeedback(button);
    this.flash(this.t("download_started"), "download");
  }
  copyText(text: string, button?: HTMLElement, success = "copied"): void {
    void this.copyToClipboard(text).then(ok => {
      if (ok) this.showFeedback(button);
      this.flash(this.t(ok ? success : "copy_failed"), ok ? "success" : "error");
    });
  }
  private copyCode(m: MsgDataT, button?: HTMLElement): void {
    this.copyText(m.code?.content ?? "", button, "code_copied");
  }
  private copyToClipboard(text: string): Promise<boolean> {
    return copyToClipboard(text, this.t("copy_failed"), this.t("close"));
  }

  /** 进入代码模式后自动聚焦代码输入框（按视口选可见的：移动端 footer / 桌面端 upload） */
  private focusCodeEditor(): void {
    if (!this.codeMode) return;
    void this.updateComplete.then(() => {
      const sel = window.innerWidth <= 640
        ? "footer.composer .code-editor.open textarea"
        : ".upload .code-editor.open textarea";
      this.shadowRoot?.querySelector<HTMLTextAreaElement>(sel)?.focus();
    });
  }

  /* ---------- render ---------- */
  render() {
    const pv = this.preview;
    const dialogOpen = !!(pv || this.sheet);
    return html`
      <div class="container" ?inert=${dialogOpen}>
      <header class="app">
        <div class="logo ${this.connState}" role="button" tabindex="0" title=${this.t("sheet_settings")} @click=${() => { if (this.debounceKey("settings", 300)) this.sheet = "settings"; }} @keydown=${(e: KeyboardEvent) => { if ((e.key === "Enter" || e.key === " ") && this.debounceKey("settings", 300)) { e.preventDefault(); this.sheet = "settings"; } }}>filesyncEX</div>
        <div class="spacer"></div>
        <button class="iconbtn" title=${this.t("qr")} @click=${() => { if (this.debounceKey("qr", 300)) this.openQr(); }}>${I_QR}</button>
        <button class="iconbtn" title=${this.t("theme")} @click=${() => { if (this.debounceKey("theme", 300)) this.toggleTheme(); }}>${this.theme === "dark" ? I_MOON : I_SUN}</button>
      </header>

      <!-- 桌面端：顶部上传区 -->
      <section class="upload" @drop=${this.onDrop} @dragover=${(e: DragEvent) => e.preventDefault()}>
        <div class="upload-row ${this.codeMode ? "code-mode" : ""}">
          <button class="btn btn-file" @click=${() => { if (this.debounceKey("file", 400)) this.shadowRoot?.querySelector<HTMLInputElement>(".file-input")?.click(); }}>${I_UP}${this.t("file")}</button>
          <input class="input" .value=${this.text} placeholder=${this.t("input_placeholder")} @input=${(e: Event) => (this.text = (e.target as HTMLInputElement).value)} @keydown=${this.onComposerKeyDown} />
          <div class="code-editor ${this.codeMode ? "open" : ""}">
            <div class="ce-top">${renderLangBar(ctx(this), false)}</div>
            <textarea .value=${this.codeText} placeholder=${this.t("code_placeholder")} @input=${(e: Event) => (this.codeText = (e.target as HTMLTextAreaElement).value)} @keydown=${this.onComposerKeyDown}></textarea>
          </div>
          <button class="bracebtn ${this.codeMode ? "on" : ""}" title=${this.t("code_mode")} @click=${() => { if (this.debounceKey("codemode", 300)) { this.codeMode = !this.codeMode; this.focusCodeEditor(); } }}>&#123;&#125;</button>
          <button class="btn send" @click=${() => { if (this.debounceKey("send", 600)) this.codeMode ? this.sendCode() : this.sendText(); }}>${this.t("send")}</button>
        </div>
        <input type="file" class="file-input" multiple hidden @change=${(e: Event) => {
          const input = e.target as HTMLInputElement;
          this.handleFiles(input.files);
          input.value = "";
        }} />
      </section>

      <main class="list" @scroll=${() => { if (this.delBubble?.menu) this.closeDelBubble(); }}>
        <div class="pull-clip"><div class="list-content">${renderMessages(ctx(this))}</div></div>
      </main>

      <!-- 移动端：底部输入条 -->
      <footer class="composer ${this.codeMode ? "code-mode" : ""}">
        <div class="composer-inner">
          <button class="addbtn" title=${this.t("choose_file")} @click=${() => { if (this.debounceKey("file", 400)) this.shadowRoot?.querySelector<HTMLInputElement>(".file-input")?.click(); }}>${I_PLUS}</button>
          <button class="bracebtn ${this.codeMode ? "on" : ""}" aria-label=${this.t("code_mode")} aria-pressed=${this.codeMode} @click=${() => { if (this.debounceKey("codemode", 300)) { this.codeMode = !this.codeMode; this.focusCodeEditor(); } }}>&#123;&#125;</button>
          ${this.codeMode
            ? renderLangBar(ctx(this), true)
            : html`<input class="input" .value=${this.text} placeholder=${this.t("input_placeholder_mobile")} @input=${(e: Event) => (this.text = (e.target as HTMLInputElement).value)} @keydown=${this.onComposerKeyDown} />`}
          <button class="sendbtn" aria-label=${this.t("send")} @click=${() => { if (this.debounceKey("send", 600)) this.codeMode ? this.sendCode() : this.sendText(); }}>${I_SEND}</button>
        </div>
        ${this.codeMode ? html`<div class="code-editor open"><textarea .value=${this.codeText} placeholder=${this.t("code_placeholder")} @input=${(e: Event) => (this.codeText = (e.target as HTMLTextAreaElement).value)} @keydown=${this.onComposerKeyDown}></textarea></div>` : nothing}
      </footer>
      </div>

      ${this.timeline.unread ? html`<button class="unread" ?inert=${dialogOpen} @click=${this.scrollToLatest}>
        ${window.innerWidth <= 640 ? "↓" : "↑"} ${this.timeline.unread} ${this.t("unread")}</button>` : nothing}
      ${this.sheet ? this.renderSheet() : nothing}
      ${pv ? this.renderPreview(pv) : nothing}
      ${renderNotice(ctx(this))}
      ${this.codeMode && window.innerWidth <= 640 ? html`<div class="code-mask" @wheel=${(e: WheelEvent) => { e.preventDefault(); e.stopPropagation(); }} @click=${() => { if (this.debounceKey("code-mask", 300)) this.codeMode = false; }}></div>` : nothing}
      ${renderMenu(this.delBubble, key => this.t(key), action => this.menuAction(action))}
      <div class="toasts" role="status">${this.toasts.map(to => html`
        <div class="toast ${to.kind} ${to.leaving ? "leaving" : to.show ? "show" : ""}">
          <span class="toast-icon" aria-hidden="true">${toastIcons[to.kind]}</span><span>${to.text}</span>
        </div>`)}</div>
    `;
  }

  private renderSheet() {
    const s = this.sheet;
    const close = () => (this.sheet = null);
    let content: unknown;
    if (s === "attach") {
      content = html`<div class="attach-grid">
        <button class="att" @click=${() => { if (this.debounceKey("attach-album", 300)) this.flash(this.t("proto_album")); }}><span class="ai">${I_IMG}</span>${this.t("attach_album")}</button>
        <button class="att" @click=${() => { if (this.debounceKey("attach-camera", 300)) this.flash(this.t("proto_camera")); }}><span class="ai pink">📷</span>${this.t("attach_camera")}</button>
        <button class="att" @click=${() => { if (this.debounceKey("attach-file", 400)) { this.shadowRoot?.querySelector<HTMLInputElement>(".file-input")?.click(); close(); } }}><span class="ai">${I_FILE}</span>${this.t("attach_file")}</button>
      </div>`;
    } else if (s === "progress") {
      content = html`<div class="qlist">${this.uploads.length === 0 ? html`<div class="qitem-row"><div class="qname" style="color:var(--muted)">${this.t("no_upload_task")}</div></div>` : this.uploads.map((u) => html`<div class="qitem-row"><div class="qname">${ellipsizeFileName(u.name)} <small>${u.pct < 0 ? this.t("failed") : fmtSize(u.size)}</small></div><div class="qbar"><i style="width:${u.pct < 0 ? 100 : u.pct}%"></i></div><div class="qmeta"><span>${u.pct < 0 ? this.t("upload_failed") : u.pct + "%"}</span></div></div>`)}</div>`;
    } else if (s === "settings") {
      // WS 地址与 httpUrl 同源（真实局域网 IP + 端口），仅协议不同
      content = html`<div class="pull-clip">${renderSettings(this)}</div>`;
    } else if (s === "qr") {
      content = html`<div class="qrbox">${this.qrDataUrl ? html`<img src="${this.qrDataUrl}" alt=${this.t("qr")} />` : html`<div class="qr-loading">${this.t("qr_loading")}</div>`}</div><p>${this.t("qr_hint", { url: this.httpUrl })}</p>${this.lanIps.length ? html`<p class="muted">${this.t("qr_alt", { ips: this.lanIps.join(" / ") })}</p>` : nothing}`;
    }
    const title = this.t(`sheet_${s}`);
    return html`<div class="mask" @mousedown=${(e: MouseEvent) => { if (e.target === e.currentTarget) close(); }}>
      <div class="panel-shell ${s === "qr" ? "qr" : ""} ${s === "settings" ? "settings-panel" : ""}" role="dialog" aria-modal="true" aria-label=${title} ?inert=${!!this.preview}>
        <div class="panel" @click=${(e: Event) => e.stopPropagation()}>
          <div class="handle"></div>
          <button type="button" class="ptitle" title=${this.t("close")} @click=${close}>${title}</button>
          ${content}
        </div>
      </div>
    </div>`;
  }

  private renderPreview(pv: { kind: string; msg: MsgDataT }) {
    const f = pv.msg.file;
    let body: unknown;
    if (pv.kind === "image") body = html`<img class="ph" src="${f?.url ?? ""}" alt="" @mousedown=${(e: MouseEvent) => this.gestures.startDrag(e)} />`;
    else if (pv.kind === "video") body = html`<video class="ph" src="${f?.url ?? ""}" controls playsinline webkit-playsinline></video>`;
    else if (pv.kind === "audio") body = html`<audio class="ph" src="${f?.url ?? ""}" controls style="width:80%"></audio>`;
    else if (pv.kind === "code") body = html`<div class="codeview" tabindex="0"><span class="code-content">${renderCode(pv.msg.code?.content ?? "", pv.msg.code?.lang ?? "ts")}</span></div>`;
    const title = pv.kind === "image" ? this.t("pv_image") : pv.kind === "video" ? this.t("pv_video") : pv.kind === "audio" ? this.t("pv_audio") : this.t("pv_code");
    const footBtn = html`<button class="btn feedback" @click=${(e: MouseEvent) => {
      if (this.debounceKey("pv-action", 600)) this.previewAction(e.currentTarget as HTMLElement);
    }}><span>${this.t(pv.kind === "code" ? "copy" : "download")}</span>
      <span class="done">✓ ${this.t(pv.kind === "code" ? "copied" : "requested")}</span></button>`;
    return html`<div class="viewer open" role="dialog" aria-modal="true" aria-label=${title}>
      <div class="vtop">
        <span class="vt">${title}</span>
        <button class="close" aria-label=${this.t("close")} @click=${() => {
          if (this.debounceKey("pv-close", 300)) this.closePreview();
        }}>✕</button>
      </div>
      <div class="vbody ${pv.kind === "image" ? "pv-img" : ""}" @click=${(e: Event) => {
        if (e.target === e.currentTarget && this.debounceKey("pv-close", 300)) this.closePreview();
      }}>${body}</div>
      <div class="vfoot">${footBtn}<button class="btn pink" @click=${() => {
        if (this.debounceKey("pv-del", 600)) { this.deleteMsg(pv.msg.id); this.closePreview(); }
      }}>${this.t("delete")}</button></div>
    </div>`;
  }
}

customElements.define("filesync-app", FilesyncApp);
