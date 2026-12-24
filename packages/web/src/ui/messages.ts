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
  toasts: { id: number; text: string; leaving: boolean; show: boolean }[];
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
  copyText: (text: string) => void;
  copyCode: (m: MsgDataT) => void;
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
    if (app.msgs.length === 0) return html`<div class="empty">${app.t("empty_list")}</div>`;
    const mobile = window.innerWidth <= 640;
    const recent = app.msgs.slice(-app.visibleCount);
    const ordered = mobile ? recent : recent.reverse();
    const more = recent.length < app.msgs.length
      ? html`<button class="older" @click=${() => app.loadOlder()}>${app.t("older")}</button>` : nothing;
    const range = app.timeline.range(ordered);
    const uploads = new Map<string, UploadRec>();
    for (const rec of app.uploads) uploads.set(rec.key, rec);
    const rows = repeat(ordered.slice(range.start, range.end), m => m.id, (m, i) => {
      const day = dayLabel(app.lang, m.ts, mobile);
      const prev = ordered[range.start + i - 1];
      const separator = !prev || day !== dayLabel(app.lang, prev.ts, mobile);
      const cover = m.file?.cover ?? app.videoCovers.get(m.id);
      const task = m.id.startsWith("upload-") ? uploads.get(m.id) : undefined;
      const dependencies: unknown[] = [m, mobile, app.lang, app.self?.deviceId, app.delBubble?.id === m.id,
        app.playingId === m.id, app.delivery.get(m.id), app.expanded.has(m.id), cover,
        app.readyThumbs.has(cover ?? m.file?.url ?? "")];
      // 上传记录原地更新，只重绘自身状态或可见进度发生变化的任务。
      if (task) dependencies.push(task, task.phase, task.pct, task.verifyPct, task.paused, task.fail, !!task.file, task.settling);
      return html`<div class="timeline-row" data-row=${m.id}>${separator ? html`<div class="day">${day}</div>` : nothing}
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

function renderMsg(app: AppCtx, m: MsgDataT, rec?: UploadRec): unknown {
    const f = m.file;
    const mobile = window.innerWidth <= 640;
    // 上传占位卡：结构与真实消息完全一致（对应类型主体 + mm 信息行 + ops 操作行），主体叠磨砂层 + 中心圆形进度环
    if (m.id.startsWith("upload-")) {
      // 真实消息已到、但缩略图还没解码出来（settling）→ 继续走占位卡外观，盖住那一帧空白
      const settling = !!rec?.settling;
      const progress = rec?.phase === "preparing" ? rec.verifyPct : rec?.pct;
      const pct = settling ? 100 : Math.max(0, Math.min(100, progress ?? 0));
      const failed = !settling && !!rec?.fail;
      const retryable = failed && !!rec?.file;
      // 按文件类型决定占位卡结构与尺寸（匹配真实消息）：image/video=16:9，audio=播放条，file=图标行
      const uk = (rec?.kind ?? m.kind) as string;
      const media = uk === "image" || uk === "video";
      const R = media ? 30 : uk === "audio" ? 20 : 16;
      const C = 2 * Math.PI * R;
      const ringSize = media ? 68 : uk === "audio" ? 48 : 40;
      // finishing/saved = 分片已全部传完、服务端正在组装校验：进度环不再变化，改为旋转弧 + 明确文案，
      // 否则用户会盯着 100% 以为卡死（大文件组装在机械盘上要 1~5 秒）。
      const spinning = !settling && (rec?.phase === "finishing" || rec?.phase === "saved");
      // 0% / 100% 这两个「纹丝不动」的时刻都要给文字说明；进度动起来时自动隐藏
      const phPhase = rec?.phase ?? "uploading";
      const phHintText = rec?.paused ? app.t(rec.file ? "paused" : "reselect")
        : rec?.phase === "queued" ? app.t("queued")
        : rec?.phase === "preparing" && rec.verifyPct !== undefined
        ? app.t("verifying")
        : settling
        ? ""
        : pct === 0
          ? app.t(phPhase === "preparing" ? "ph_hashing" : "ph_uploading")
          : phPhase === "finishing"
            ? app.t("ph_finishing")
            : phPhase === "saved"
              ? app.t("ph_saved")
              : "";
      // finishing 时不画进度环（dashoffset 恒为 0，看着就是卡住），只留旋转弧
      const ring = html`<div class="ph-ring ${failed ? "fail" : ""} ${spinning ? "finishing" : ""} ${settling ? "settling" : ""}">
        <div class="ph-ring-box">
          ${spinning
            ? html`<span class="ph-spin"></span>`
            : html`<svg viewBox="0 0 ${ringSize} ${ringSize}" width="${ringSize}" height="${ringSize}">
                <circle cx="${ringSize / 2}" cy="${ringSize / 2}" r="${R}" fill="none" stroke="var(--line)" stroke-width="5"/>
                <circle cx="${ringSize / 2}" cy="${ringSize / 2}" r="${R}" fill="none" stroke="${failed ? "var(--pink)" : "var(--primary)"}" stroke-width="5" stroke-linecap="round"
                  stroke-dasharray="${C}" stroke-dashoffset="${failed ? 0 : C * (1 - pct / 100)}" transform="rotate(-90 ${ringSize / 2} ${ringSize / 2})"/>
              </svg>`}
          ${settling ? "" : html`<span class="ph-pct" style="${spinning ? "font-size:15px" : ""}">${failed ? "!" : pct + "%"}</span>`}
        </div>
        ${phHintText ? html`<span class="ph-hint ${spinning ? "finishing" : ""}">${phHintText}</span>` : ""}
      </div>`;
      // 磨砂层（盖主体区）——由 CSS .ph-blur 提供
      const blur = html`<div class="ph-blur"></div>`;
      // 主体内容（对应真实消息的缩略图 / 播放条 / 图标行骨架）
      let phBody: unknown;
      if (media) {
        phBody = html`<div class="ph-body">${blur}<span class="ph-icon-bg">${uk === "video" ? html`<span class="ph-vplay">▶</span>` : I_IMG}</span>${ring}</div>`;
      } else if (uk === "audio") {
        phBody = html`<div class="ph-body audio">${blur}<div class="ph-ap"><span class="ph-play">${I_PLAY}</span><div class="ph-wave">${waveBars()}<i class="fill"></i><i class="ind"></i></div></div>${ring}</div>`;
      } else {
        phBody = html`<div class="ph-body file">${blur}<span class="ph-ic">${I_FILE}</span>${ring}</div>`;
      }
      // 文件/音频卡没有信息行（卡高必须与真实卡一致），失败提示改为叠在主体底部的一行小字
      if (failed && !media) {
        phBody = html`<div class="ph-body ${uk}">${blur}${uk === "audio" ? html`<div class="ph-ap"><span class="ph-play">${I_PLAY}</span><div class="ph-wave">${waveBars()}<i class="fill"></i><i class="ind"></i></div></div>` : html`<span class="ph-ic">${I_FILE}</span>`}${ring}<span class="ph-fail">${retryable ? app.t("resume_click") : app.t("upload_failed_ph")}</span></div>`;
      }
      // 信息行（同真实消息 .mm：文件名 + 大小；失败的大文件提示可点击续传）
      const mm = html`<div class="ph-mm">
        ${failed ? html`<span class="name ${retryable ? "retry" : ""}">${app.t(retryable ? "resume_click" : "upload_failed_ph")}</span>`
          : fileLabel(f?.name, app.t("upload_ph"))}
        <span class="size">${f ? fmtSize(f.size) : ""}</span>
      </div>`;
      // 操作行（同真实消息 .ops：下载占位按钮）。必须用**与真实卡完全相同**的按钮样式
      // （真实卡是 .btn，没有 .secondary 的 1px 边框）—— 差 2px 就会让占位卡比真实卡矮/高一截。
      const ops = html`<div class="ph-ops"><span class="btn ph-down">${I_DOWN}${app.t("download")}</span></div>`;
      // 图片/视频卡的真实结构是「16:9 主体 + 绝对定位的 .ovl（文件名行 + 按钮行）」，占位卡照此排布；
      // 文件/音频卡的真实结构是「主体（自带文件名）+ .ops」，所以占位卡**不加**信息行 ——
      // 多一行就会让占位卡比真实卡高出一行（实测 29px），揭层时就是一次高度跳动。
      // settling 阶段还要把真实卡片一起盖住（.ph-cover）：磨砂层是半透明的，否则会看到两套内容叠在一起。
      return html`<div class="msg">
        <div class="avatar">${(m.sender.deviceName[0] ?? "?").toUpperCase()}</div>
        <div class="body">
          <div class="head"><span class="who">${m.sender.deviceName}</span><time>${fmtTime(m.ts)}</time></div>
          <div class="task-line">
            <span>${rec?.name}</span>
            ${rec && !spinning && !settling ? html`
              ${rec.paused || failed
                ? html`<button class="task-resume" @click=${() => app.retryUpload(rec)}>${app.t(rec.file ? "resume" : "reselect")}</button>`
                : html`<button class="task-pause" @click=${() => app.pauseUpload(rec)}>${app.t("pause")}</button>`}
              <button class="task-cancel" @click=${() => app.cancelUpload(rec)}>${app.t("cancel")}</button>` : nothing}
          </div>
          <div class="card upload-ph ${uk} ${retryable ? "retry" : ""} ${settling ? "settling" : ""}" @click=${retryable ? () => { void app.retryUpload(rec!); } : undefined}>
            ${settling ? html`<div class="ph-cover"></div>` : ""}
            ${phBody}
            ${media ? mm : ""}
            ${ops}
          </div>
        </div>
      </div>`;
    }
    const delivery = app.delivery.get(m.id);
    const delBtn = delivery ? nothing : html`<button class="del-corner" title=${app.t("delete")} @click=${() => { if (app.debounceKey("del-" + m.id, 500)) app.deleteMsg(m.id); }}>${I_TRASH}</button>`;
    const copyBtn = html`<button class="btn" @click=${() => { if (app.debounceKey("copy-" + m.id, 800)) app.copyText(m.text ?? ""); }}>${I_COPY}${app.t("copy")}</button>`;
    const copyCodeBtn = html`<button class="btn" @click=${() => { if (app.debounceKey("copy-" + m.id, 800)) app.copyCode(m); }}>${I_COPY}${app.t("copy")}</button>`;
    const downBtn = html`<a class="btn" href="${f?.url ?? "#"}" download @click=${(e: Event) => { if (!app.debounceKey("down-" + m.id, 800)) e.preventDefault(); }}>${I_DOWN}${app.t("download")}</a>`;
    const head = html`<span class="who">${m.sender.deviceName}</span>${app.self && m.sender.deviceId === app.self.deviceId ? html`<span class="me">${app.t("me")}</span>` : ""}<time>${fmtTime(m.ts)}</time>`;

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
      case "code":
        content = html`<div class="card code">
          <div class="code-head"><span class="lang">${m.code?.lang ?? "code"}</span></div>
          <pre role="button" tabindex="0" aria-label=${app.t("pv_code")}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              if (!e.repeat) (e.currentTarget as HTMLElement).click();
            }}
            @click=${() => { if (app.debounceKey("pv-" + m.id, 400)) app.openPreview("code", m); }}>${renderCode(m.code?.content ?? "", m.code?.lang ?? "ts")}</pre>
          <div class="ops">${copyCodeBtn}</div>${delBtn}
        </div>`;
        break;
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
        const settle = !!coverUrl && !app.readyThumbs.has(coverUrl);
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
              <div class="meta">${fileLabel(f?.name, app.t("file_name"))}<span class="sub">${f ? `${fmtSize(f.size)} · ${fmtType(app.lang, f.name, f.mime)}` : ""}</span></div>
            </div>
            <div class="ops">${downBtn}</div>${delBtn}
          </div>`;
        break;
    }

    return html`<div class="msg ${app.delBubble?.id === m.id ? "del-selected" : ""}" data-id="${m.id}" @contextmenu=${(e: Event) => { if (window.innerWidth <= 640) e.preventDefault(); }}>
      <div class="avatar">${(m.sender.deviceName[0] ?? "?").toUpperCase()}</div>
      <div class="body">
        <div class="head">${head}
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

