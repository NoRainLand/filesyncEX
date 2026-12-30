import type { Timeline } from "../controllers/timeline.js";
import { repeat } from "lit/directives/repeat.js";
import { guard } from "lit/directives/guard.js";
import LinkifyIt from "linkify-it";
import { html, nothing } from "lit";
import type { MsgDataT } from "@filesyncex/protocol";
import type { Lang } from "../i18n.js";
import { dayLabel, fmtType } from "../i18n.js";
import { type UploadLimitsT } from "../api.js";
import { fmtTime, fmtSize, fmtDur, fileLabel, waveBars } from "./helpers.js";
import { renderCode } from "./highlight.js";
import { I_FILE, I_IMG, I_COPY, I_DOWN, I_PLAY, I_PAUSE, I_TRASH } from "./icons.js";
import { LANG_LIST, langLabel } from "./lang.js";

/** 上传任务记录（占位卡）：file 保留 File 引用以便断点续传 */
export interface UploadRec {
  key: string;
  name: string;
  pct: number;
  sent?: number;
  speed?: number;
  verifyPct?: number;
  size: number;
  kind: string;
  fail?: boolean;
  paused?: boolean;
  modified?: number;
  uploadId?: string;
  cacheKey?: string;
  controller?: AbortController;
  file?: File;
  coverKey?: string;
  /** 当前阶段：preparing=读首片算特征值 / uploading=上传分片 / finishing=分片已传完、服务端组装校验中 / saved=已保存但消息未回推 */
  phase?: "queued" | "preparing" | "uploading" | "finishing" | "saved";
  /** 真实消息 id（WS 广播到达时据此把占位卡原地替换成真实消息） */
  realId?: string;
  /** 本机预生成的消息 id：占位卡 id = `upload-<msgId>`，WS 广播与 HTTP 响应两条路径都靠它认领占位卡 */
  msgId?: string;
  /** 正在「揭层」：真实消息已就位，只等缩略图解码完成再撤掉占位外观 */
  settling?: boolean;
  /** 揭层时在等的那张缩略图 URL（"" = 无图可等）—— 只有它的 onload 才能收掉这条记录 */
  thumbUrl?: string;
}

/**
 * 渲染器要访问的组件状态/方法（结构化类型，避免 ui 模块反向 import app.ts 造成循环依赖）。
 * 只列出这些渲染函数真正用到的东西，便于阅读与收敛。
 */
export interface AppCtx {
  msgs: MsgDataT[];
  delivery: Map<string, "sending" | "failed">;
  retryMessage(id: string): void;
  visibleCount: number;
  timeline: Timeline;
  loadOlder(): void;
  expanded: Set<string>;
  toggleExpanded(id: string): void;
  peers: unknown[];
  self: { deviceId: string } | null;
  lang: Lang;
  uploads: UploadRec[];
  delBubble: { id: string } | null;
  playingId: string | null;
  theme: "light" | "dark";
  connState: "connecting" | "connected" | "disconnected";
  appVer: string;
  httpUrl: string;
  nick: string;
  codeLang: string;
  langOpen: boolean;
  notices: { id: number; level: string; message: string }[];
  sheet: "attach" | "progress" | "settings" | "qr" | null;
  videoCovers: Map<string, string>;
  /** 服务器下发的上传限制（判定「失败后是否值得断点续传」时用直传阈值） */
  limits: UploadLimitsT | null;
  /**
   * 已就绪的缩略图 URL 集合（真实消息的图片/视频封面加载完成后由 app 登记）。
   * 占位卡切真实消息时先盖住「还没解码出来」的一帧，避免闪一下空白 —— 见 renderMsg 的 settling 分支。
   */
  readyThumbs: Set<string>;
  /** 登记「该缩略图已解码完成」：占位卡据此决定何时揭掉磨砂层（见 renderMsg settling 分支） */
  markThumbReady: (url: string) => void;
  t: (key: string, vars?: Record<string, string>) => string;
  debounceKey: (key: string, wait: number) => boolean;
  deleteMsg: (id: string) => void;
  pauseUpload(rec: UploadRec): void;
  cancelUpload(rec: UploadRec): void;
  retryUpload: (rec: UploadRec) => void | Promise<void>;
  openPreview: (kind: string, msg: MsgDataT) => void;
  captureVideoCover: (m: MsgDataT) => void | Promise<void>;
  toggleAudio: (m: MsgDataT) => void;
  seekAudio: (m: MsgDataT, e: MouseEvent) => void;
  copyText(text: string, button?: HTMLElement): void;
  copyCode(m: MsgDataT, button?: HTMLElement): void;
  downloadRequested(button: HTMLElement): void;
  noticeLevelLabel: (level: string) => string;
  dismissNotice: (id: number) => void;
  confirmNotice: (id: number) => void;
}

/** 消息区渲染（消息卡片 / 上传占位卡 / 文本链接 / 语言下拉 / 通知弹窗） */

/**
 * 组件实例 → 渲染上下文。
 * FilesyncApp 的 t()/openPreview() 等被声明为 private（只在本组件内使用），而结构化类型要求
 * 上下文成员必须公开可见，故在**这一处**做一次受控断言，其余渲染代码保持强类型。
 */
export function ctx(app: unknown): AppCtx {
  return app as AppCtx;
}

export function renderNotice(app: AppCtx) {
    if (app.notices.length === 0) return nothing;
    return html`<div class="notice-mask">${app.notices.map((n) => {
      const isReconnecting = n.level === "reconnecting";
      const locked = isReconnecting || n.level === "shutdown" || n.level === "maintenance" || n.level === "disconnected";
      return html`<div class="notice-panel ${n.level}">
        ${locked ? nothing : html`<button class="nclose" title=${app.t("close")} @click=${() => { if (app.debounceKey("notice-close-" + n.id, 300)) app.dismissNotice(n.id); }}>✕</button>`}
        <div class="ntitle">${app.noticeLevelLabel(n.level)}</div>
        <div class="nbody">${n.message}${isReconnecting ? html`<span class="dots"></span>` : ""}</div>
        ${isReconnecting ? nothing : html`<button class="btn" @click=${() => app.confirmNotice(n.id)}>${app.t("reconnect_confirm")}</button>`}
      </div>`;
    })}</div>`;
  }
  /* ---------- 消息渲染（按天分组；桌面端从新到旧，最新在上） ---------- */
export function renderMessages(app: AppCtx): unknown {
    const mobile = window.innerWidth <= 640;
    if (!app.msgs.length) return html`<div class="empty">
      <svg viewBox="0 0 52 40" width="52" height="40" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="2" y="4" width="32" height="23" rx="3"/><path d="M16 27v7M9 34h14M11 13h13l-3-3m3 9H11l3 3"/>
        <rect x="38" y="12" width="12" height="24" rx="2"/><path d="M43 32h2"/>
      </svg>
      <strong>${app.t("empty_list")}</strong>${app.t(mobile ? "empty_mobile" : "empty_desktop")}
    </div>`;
    const recent = app.msgs.slice(-app.visibleCount);
    const ordered = mobile ? recent : recent.reverse();
    const more = recent.length < app.msgs.length
      ? html`<button class="older" @click=${() => app.loadOlder()}>${app.t("older")}</button>` : nothing;
    const range = app.timeline.range(ordered);
    const uploads = new Map<string, UploadRec>();
    for (const rec of app.uploads) uploads.set(rec.key, rec);
    const rows = repeat(ordered.slice(range.start, range.end), m => m.id, (m, i) => {
      const day = dayLabel(app.lang, m.ts);
      const prev = ordered[range.start + i - 1];
      const separator = !prev || day !== dayLabel(app.lang, prev.ts);
      const grouped = !separator && prev.sender.deviceId === m.sender.deviceId && Math.abs(m.ts - prev.ts) < 60_000;
      const mine = m.sender.deviceId === app.self?.deviceId;
      const cover = m.file?.cover ?? app.videoCovers.get(m.id);
      const task = m.id.startsWith("upload-") ? uploads.get(m.id) : undefined;
      const dependencies: unknown[] = [m, mobile, app.lang, app.self?.deviceId, app.delBubble?.id === m.id,
        app.playingId === m.id, app.delivery.get(m.id), app.expanded.has(m.id), cover,
        app.readyThumbs.has(cover ?? m.file?.url ?? "")];
      // 上传记录原地更新，只重绘自身状态或可见进度发生变化的任务。
      if (task) dependencies.push(task, task.phase, task.pct, task.sent, task.speed, task.verifyPct, task.paused, task.fail, !!task.file, task.settling);
      return html`<div class="timeline-row ${grouped ? "grouped" : ""} ${mine ? "mine" : ""}" data-row=${m.id}>
        ${separator ? html`<div class="day">${day}</div>` : nothing}
        ${guard(dependencies, () => renderMsg(app, m, task))}</div>`;
    });
    return html`${mobile ? more : nothing}
      <div style="height:${range.before}px"></div>${rows}<div style="height:${range.after}px"></div>
      ${mobile ? nothing : more}`;
}

const links = new LinkifyIt({ fuzzyEmail: false, fuzzyIP: false });
function renderText(app: AppCtx, text: string): unknown {
  const parts: unknown[] = [];
  let last = 0;
  // 中文标点不属于链接，保留其在原文中的位置。
  for (const token of text.matchAll(/[^，。！？；、【】「」（）：“”\s]+/gu)) {
    for (const link of links.match(token[0]) ?? []) {
      if (!/^https?:[/][/]/i.test(link.url)) continue;
      const start = token.index! + link.index;
      parts.push(text.slice(last, start));
      parts.push(html`<a class="bubble-link" href=${link.url} target="_blank" rel="noopener"
        @click=${(event: MouseEvent) => openTextLink(app, event, link.url)}>${link.raw}</a>`);
      last = token.index! + link.lastIndex;
    }
  }
  parts.push(text.slice(last));
  return parts;
}

export function openTextLink(app: AppCtx, e: MouseEvent, url: string): void {
    e.preventDefault();
    e.stopPropagation();
    if (!app.debounceKey("link-" + url, 500)) return;
    window.open(url, "_blank", "noopener");
  }

function uploadStatus(rec: UploadRec): string {
  if (rec.fail) return rec.file ? "resume_click" : "upload_failed_ph";
  if (rec.paused) return rec.file ? "paused" : "reselect";
  if (rec.settling || rec.phase === "saved") return "ph_saved";
  switch (rec.phase) {
    case "queued": return "queued";
    case "preparing": return rec.verifyPct === undefined ? "ph_hashing" : "verifying";
    case "finishing": return "ph_finishing";
    default: return "ph_uploading";
  }
}

function renderUpload(app: AppCtx, m: MsgDataT, rec: UploadRec) {
  const finishing = rec.settling || rec.phase === "finishing" || rec.phase === "saved";
  const verifying = rec.phase === "preparing" && rec.verifyPct !== undefined;
  const progress = verifying ? rec.verifyPct : rec.pct;
  const pct = finishing ? 100 : Math.max(0, Math.min(100, progress ?? 0));
  const status = app.t(uploadStatus(rec));
  const retryable = rec.fail && rec.file;
  const icon = rec.kind === "image" ? I_IMG : rec.kind === "video" ? I_PLAY : I_FILE;
  const size = fmtSize(rec.size);
  const detail = !verifying && !finishing && !rec.paused && !rec.fail && rec.sent !== undefined
    ? fmtSize(rec.sent) + " / " + size
    : size + " · " + status;
  const sent = rec.sent ?? 0;
  const speed = !rec.paused && !rec.fail && !finishing && sent > 0 && sent < rec.size ? rec.speed : undefined;
  const seconds = speed ? Math.ceil((rec.size - sent) / speed) : 0;
  return html`<div class="msg">
    <div class="avatar">${(m.sender.deviceName[0] ?? "?").toUpperCase()}</div>
    <div class="body">
      <div class="head">${messageHeader(app, m)}</div>
      <div class="card upload-ph ${rec.kind} ${retryable ? "retry" : ""} ${rec.paused ? "paused" : ""} ${rec.fail ? "failed" : ""}"
        style="--progress: ${pct}%"
        @click=${retryable ? () => app.retryUpload(rec) : undefined}>
        <div class="upload-fill" style="transform: scaleX(${pct / 100})" role="progressbar"
          aria-label=${rec.name} aria-valuenow=${pct} aria-valuetext=${status + " " + pct + "%"}></div>
        <div class="file task-line">
          <span class="ic">${icon}</span>
          <div class="meta">
            ${fileLabel(rec.name, "", true)}
            <div class="sub">${detail}</div>
            ${speed ? html`<div class="transfer-rate">
              <span>↑ ${fmtSize(speed)}/s</span>
              ${seconds >= 3 ? html`<span>${app.t("eta", { time: fmtDur(seconds) })}</span>` : nothing}
            </div>` : nothing}
          </div>
          <strong class="upload-pct">${pct}%</strong>
        </div>
        <div class="ops ph-ops ${finishing ? "finishing" : ""}" ?inert=${finishing} @click=${(e: Event) => {
          // 失败卡片可点击重试，按钮操作只触发一次。
          if (e.target instanceof Element && e.target.closest("button")) e.stopPropagation();
        }}>
          ${rec.paused || rec.fail
            ? html`<button class="btn task-resume" @click=${() => app.retryUpload(rec)}>${app.t(rec.file ? "resume" : "reselect")}</button>`
            : html`<button class="btn task-pause" @click=${() => app.pauseUpload(rec)}>${app.t("pause")}</button>`}
          <button class="btn task-cancel" @click=${() => app.cancelUpload(rec)}>${app.t("cancel")}</button>
        </div>
      </div>
    </div>
  </div>`;
}

function messageHeader(app: AppCtx, m: MsgDataT) {
  return html`<span class="who">${m.sender.deviceName}</span>
    ${m.sender.deviceId === app.self?.deviceId ? html`<span class="me">${app.t("me")}</span>` : nothing}
    <time>${fmtTime(m.ts)}</time>`;
}

function renderMsg(app: AppCtx, m: MsgDataT, rec?: UploadRec): unknown {
    if (rec) return renderUpload(app, m, rec);
    const f = m.file;
    const mobile = window.innerWidth <= 640;
    const delivery = app.delivery.get(m.id);
    const delBtn = delivery ? nothing : html`<button class="del-corner" title=${app.t("delete")} @click=${() => { if (app.debounceKey("del-" + m.id, 500)) app.deleteMsg(m.id); }}>${I_TRASH}</button>`;
    const copyBtn = html`<button class="btn feedback" @click=${(e: MouseEvent) => {
      if (!app.debounceKey("copy-" + m.id, 800)) return;
      const button = e.currentTarget as HTMLElement;
      if (m.kind === "code") app.copyCode(m, button);
      else app.copyText(m.text ?? "", button);
    }}><span>${I_COPY}${app.t("copy")}</span><span class="done">✓ ${app.t("copied")}</span></button>`;
    const downBtn = html`<a class="btn feedback" href="${f?.url ?? "#"}" download @click=${(e: MouseEvent) => {
      if (!f?.url || !app.debounceKey("down-" + m.id, 800)) e.preventDefault();
      else app.downloadRequested(e.currentTarget as HTMLElement);
    }}><span>${I_DOWN}${app.t("download")}</span><span class="done">✓ ${app.t("requested")}</span></a>`;

    let content: unknown;
    switch (m.kind) {
      case "text":
        content = html`<div class="card text">
          <div class="bubble ${app.expanded.has(m.id) ? "expanded" : ""}">${renderText(app, m.text ?? "")}</div>
          <button class="expand" hidden @click=${() => app.toggleExpanded(m.id)}>
            ${app.t(app.expanded.has(m.id) ? "collapse" : "expand")}
          </button>
          ${mobile ? nothing : html`<div class="ops">${copyBtn}</div>`}
          ${delBtn}
        </div>`;
        break;
      case "code": {
        const header = html`<div class="code-head"><span class="lang">${m.code?.lang ?? "code"}</span></div>`;
        const code = html`<span class="code-content">${renderCode(m.code?.content ?? "", m.code?.lang ?? "ts")}</span>`;
        const preview = () => {
          if (app.debounceKey("pv-" + m.id, 400)) app.openPreview("code", m);
        };
        const onKey = (e: KeyboardEvent) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          if (!e.repeat) preview();
        };
        content = mobile
          ? html`<div class="card code" role="button" tabindex="0" aria-label=${app.t("pv_code")} @keydown=${onKey} @click=${preview}>
              ${header}<pre>${code}</pre>
            </div>`
          : html`<div class="card code">
              ${header}
              <pre role="button" tabindex="0" aria-label=${app.t("pv_code")} @keydown=${onKey} @click=${preview}>${code}</pre>
              <div class="ops">${copyBtn}</div>${delBtn}
            </div>`;
        break;
      }
      case "image": {
        // 缩略图解码完成前保持占位外观（settling），完成后登记 readyThumbs 并淡入 —— 消除「占位→真实」闪白
        const url = f?.url ?? "";
        const settle = !app.readyThumbs.has(url);
        content = html`<div class="card img ${settle ? "settling" : ""}">
            <button type="button" class="thumb" aria-label=${app.t("pv_image") + " " + (f?.name ?? "")}
              @click=${() => { if (app.debounceKey("pv-" + m.id, 400)) app.openPreview("image", m); }}>
              <img loading="lazy" decoding="async" src="${url}" alt="" @load=${() => app.markThumbReady(url)} @error=${() => app.markThumbReady(url)} />
            </button>
            <div class="ovl"><span class="mm">${fileLabel(f?.name)}<span class="size">${f ? fmtSize(f.size) : ""}</span></span><span class="ops">${downBtn}</span></div>${delBtn}
          </div>`;
        break;
      }
      case "video": {
        const cover = m.file?.cover ?? app.videoCovers.get(m.id);
        // 视频封面（服务端已存图）同样要等解码完成再揭掉占位层；没封面时用 <video> 首帧兜底，不参与 settling
        const coverUrl = cover ?? "";
        // 本地取帧的 data URL 已经就绪，只有服务端封面会登记到 readyThumbs。
        const settle = !!f?.cover && !app.readyThumbs.has(coverUrl);
        content = html`<div class="card video ${settle ? "settling" : ""}">
            <button type="button" class="vthumb" aria-label=${app.t("pv_video") + " " + (f?.name ?? "")}
              @click=${() => { if (app.debounceKey("pv-" + m.id, 400)) app.openPreview("video", m); }}>
              ${cover
                ? html`<img loading="lazy" decoding="async" class="vcover" src="${coverUrl}" alt="" @load=${() => app.markThumbReady(coverUrl)} @error=${() => app.markThumbReady(coverUrl)} />`
                : html`<video src="${f?.url ?? ""}" muted playsinline webkit-playsinline preload="metadata" @loadeddata=${() => app.captureVideoCover(m)}></video>`}
            </button>
            <div class="ovl"><span class="mm">${fileLabel(f?.name)}<span class="size">${f ? fmtSize(f.size) : ""}</span></span><span class="ops">${downBtn}</span></div>${delBtn}
          </div>`;
        break;
      }
      case "audio":
        content = html`<div class="card audio ${app.playingId === m.id ? "playing" : ""}" data-id="${m.id}">
            <div class="ap">
              <button class="play" aria-label=${app.t(app.playingId === m.id ? "stop_audio" : "play")} @click=${() => { if (app.debounceKey("play-" + m.id, 400)) app.toggleAudio(m); }}>${app.playingId === m.id ? I_PAUSE : I_PLAY}</button>
              <div class="wave" @click=${(e: MouseEvent) => app.seekAudio(m, e)}>${waveBars(f?.peaks)}<i class="fill"></i><i class="ind"></i></div>
            </div>
            <div class="mm">${fileLabel(f?.name, app.t("audio_name"))}<span class="size">${f ? fmtSize(f.size) : ""}${f?.dur ? html` · ${fmtDur(f.dur)}` : ""}</span></div>
            <div class="ops">${downBtn}</div>${delBtn}
          </div>`;
        break;
      case "file":
      default:
        content = html`<div class="card file">
            <div class="file">
              <span class="ic">${I_FILE}</span>
              <div class="meta">${fileLabel(f?.name, app.t("file_name"), true)}<span class="sub">${f ? `${fmtSize(f.size)} · ${fmtType(app.lang, f.name, f.mime)}` : ""}</span></div>
            </div>
            <div class="ops">${downBtn}</div>${delBtn}
          </div>`;
        break;
    }

    return html`<div class="msg ${app.delBubble?.id === m.id ? "del-selected" : ""}" data-id="${m.id}" @contextmenu=${(e: Event) => { if (window.innerWidth <= 640) e.preventDefault(); }}>
      <div class="avatar">${(m.sender.deviceName[0] ?? "?").toUpperCase()}</div>
      <div class="body">
          <div class="head">${messageHeader(app, m)}
          ${delivery === "failed" ? html`<button class="retry-send" @click=${() => app.retryMessage(m.id)}>${app.t("send_retry")}</button>`
            : delivery === "sending" ? app.t("sending") : nothing}
        </div>
        ${content}
      </div>
    </div>`;
  }

/** 自定义语言下拉栏：移动端向上弹出，桌面端向下弹出。 */
export function renderLangBar(app: AppCtx, upward: boolean): unknown {
  const close = (e: Event) => {
    app.langOpen = false;
    const bar = (e.currentTarget as Element).closest(".lang-bar");
    bar?.querySelector<HTMLButtonElement>(".lang-pick")?.focus({ preventScroll: true });
  };
  return html`<div class="lang-bar ${upward ? "up" : ""}" @keydown=${(e: KeyboardEvent) => {
    if (e.key !== "Escape" || !app.langOpen) return;
    e.stopPropagation();
    close(e);
  }}>
    <label>${app.t("lang")}</label>
    <div class="lang-picker">
      <button type="button" class="lang-pick" aria-expanded=${app.langOpen}
        aria-label=${app.t("lang") + " " + langLabel(app.codeLang)} @click=${(e: Event) => {
          e.stopPropagation();
          if (app.debounceKey("lang-toggle", 250)) app.langOpen = !app.langOpen;
        }}>
        <span class="lang-cur">${langLabel(app.codeLang)}</span><span class="lang-arr">${upward ? "▴" : "▾"}</span>
      </button>
      ${app.langOpen ? html`<div class="lang-list">${LANG_LIST.map(lang => html`
        <button type="button" class="lang-opt ${lang === app.codeLang ? "on" : ""}" aria-pressed=${lang === app.codeLang}
          @click=${(e: Event) => {
            e.stopPropagation();
            if (!app.debounceKey("lang-" + lang, 300)) return;
            app.codeLang = lang;
            close(e);
          }}>${langLabel(lang)}</button>`)}</div>` : nothing}
    </div>
  </div>`;
}

