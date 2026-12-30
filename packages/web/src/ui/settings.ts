import { html, nothing } from "lit";
import type { FilesyncApp } from "../app.js";
import { fmtLimitBytes } from "../api.js";
import { I_COPY, I_LINK } from "./icons.js";

export function renderSettings(app: FilesyncApp) {
  const wsUrl = app.httpUrl.replace(/^https?:/, location.protocol === "https:" ? "wss:" : "ws:") + "/ws";
  const copyValue = (value: string, label: string) => html`<button type="button" class="copy-value feedback"
    aria-label=${app.t("copy") + " " + app.t(label)} ?disabled=${!value}
    @click=${(e: MouseEvent) => app.copyText(value, e.currentTarget as HTMLElement)}>
    <span>${I_COPY}</span><span class="done">✓</span>
  </button>`;
  return html`<div class="settings">
    <!-- 连接 -->
    <p class="st-sec">${app.t("st_conn")}</p>
    <div class="st-conn ${app.connState}">
      <span class="dot ${app.connState}"></span><b>${app.t(app.connState)}</b>
      <span class="muted">${app.t("lan")}</span>
    </div>
    <div class="muted address"><span>${app.t("http_label")}</span>
      <div class="setting-value"><code>${app.httpUrl}</code>${copyValue(app.httpUrl, "http_label")}</div>
    </div>
    <div class="muted address"><span>${app.t("ws_label")}</span>
      <div class="setting-value"><code>${wsUrl}</code>${copyValue(wsUrl, "ws_label")}</div>
    </div>
    <hr />
    <!-- 昵称 -->
    <p class="st-sec">${app.t("st_nick")}</p>
    <p class="st-note">${app.t("st_nicknote")}</p>
    <label>${app.t("my_nick")}
      <input class="field" .value=${app.nick} maxlength="10" placeholder=${app.t("nick_placeholder")}
        autocapitalize="none" spellcheck="false" enterkeyhint="done"
        @input=${(e: InputEvent) => {
          if (e.isComposing) return;
          const input = e.currentTarget as HTMLInputElement;
          const value = input.value.replace(/[^A-Za-z0-9_]/g, "");
          if (value !== input.value) input.value = value;
          app.nick = value;
        }}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229 && !e.repeat && app.debounceKey("rename", 600)) app.rename();
        }} />
    </label>
    <div class="fp-row"><span class="fp-label">${app.t("device_fp")}</span>
      <div class="setting-value"><code class="fp">${app.self?.deviceId ?? ""}</code>${copyValue(app.self?.deviceId ?? "", "device_fp")}</div>
    </div>
    ${app.limits ? html`<p class="muted">${app.t("upload_limit", { size: fmtLimitBytes(app.limits.maxFileSize), chunkMin: fmtLimitBytes(app.limits.chunkSizeMin), chunkMax: fmtLimitBytes(app.limits.chunkSizeMax) })}</p>` : nothing}
    <hr />
    <!-- 语言切换 -->
    <p class="st-sec">${app.t("st_lang")}</p>
    <div class="st-lang" role="radiogroup" aria-label=${app.t("st_lang")}>
      <label class="lang-opt"><input type="radio" name="fsex-lang" .checked=${app.lang === "zh"} @change=${() => app.setLang("zh")} />${app.t("lang_zh")}</label>
      <label class="lang-opt"><input type="radio" name="fsex-lang" .checked=${app.lang === "en"} @change=${() => app.setLang("en")} />${app.t("lang_en")}</label>
    </div>
    <!-- 工具（移动端隐藏） -->
    <div class="tool-sec">
      <hr />
      <p class="st-sec">${app.t("st_tool")}</p>
      <a class="btn tool" href="https://github.com/NoRainLand/QuickSendTool/releases" target="_blank" rel="noopener">${I_LINK}${app.t("download_qst")}</a>
      <p class="muted">${app.t("tool_note")}</p>
    </div>
    <!-- 关于 -->
    <hr />
    <p class="st-sec">${app.t("st_about")}</p>
    <div class="st-about">
      <p class="app-name">filesyncEX <span class="app-ver">${app.t("version")} ${app.appVer}</span></p>
      <p class="muted">${app.t("app_desc")}</p>
      <p class="muted">${app.t("copyright")} (C) 2026 NoRainLand</p>
    </div>
    <a class="btn secondary tool" href="https://github.com/NoRainLand/filesyncEX" target="_blank" rel="noopener">${I_LINK}${app.t("goto_github")}</a>
  </div>`;
}
