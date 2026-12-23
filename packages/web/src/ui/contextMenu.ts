import { html, nothing } from "lit";
import type { MsgDataT } from "@filesyncex/protocol";
import { I_COPY, I_DOWN, I_IMG, I_LINK, I_PLAY, I_PAUSE, I_TRASH } from "./icons.js";

export interface Menu {
  id: string;
  x: number;
  y: number;
  width: number;
  arrow: number;
  above: boolean;
  menu: boolean;
  link?: string;
  actions: string[];
}

export function positionMenu(message: MsgDataT, rect: DOMRect, menu: boolean, link: string | undefined,
    anchor: number, touchY: number, playing: boolean): Menu {
  const actions = {
    text: link ? ["copy", "copy_link", "open_link"] : ["copy"],
    image: ["preview", "copy_image", "download"],
    video: ["preview", "download"],
    audio: [playing ? "stop_audio" : "play", "download"],
    code: ["copy_code", "view"],
    file: ["copy_name", "download"],
  }[message.kind];
  actions.push("delete");
  const rows = menu && actions.length === 4 ? 2 : 1;
  const height = menu ? rows * 44 + 12 : 100;
  const width = Math.min(innerWidth - 16, menu && actions.length > 2 ? 330 : 200);
  const x = Math.max(8, Math.min(anchor - width / 2, innerWidth - width - 8));
  const arrow = Math.min(width - 18, Math.max(18, anchor - x));
  const belowFits = rect.bottom + height + 20 <= innerHeight;
  const aboveFits = rect.top >= height + 20;
  const above = !belowFits && (aboveFits || touchY > innerHeight / 2);
  const edge = above ? (aboveFits ? rect.top : touchY) : (belowFits ? rect.bottom : touchY);
  const y = Math.max(8, Math.min(innerHeight - height - 8, above ? edge - height - 12 : edge + 12));
  return { id: message.id, x, y, width, arrow, above, menu, link, actions };
}

const icons: Record<string, unknown> = {
  copy: I_COPY, copy_link: I_LINK, open_link: I_LINK, copy_image: I_COPY, copy_name: I_COPY,
  copy_code: I_COPY, preview: I_IMG, view: I_IMG, play: I_PLAY, stop_audio: I_PAUSE,
  download: I_DOWN, delete: I_TRASH,
};

export function renderMenu(menu: Menu | null, t: (key: string) => string, act: (action: string) => void) {
  if (!menu) return nothing;
  const close = () => act("cancel");
  return html`<div class="del-mask" @click=${close} @touchmove=${close}></div>
    <div class="del-bubble ${menu.above ? "above" : ""} ${menu.menu ? "text-actions" : ""} ${menu.actions.length === 4 ? "two-rows" : ""}"
      style="left:${menu.x}px;top:${menu.y}px;width:${menu.width}px;--arrow:${menu.arrow}px">
      ${menu.menu ? menu.actions.map(action => html`
        <button type="button" class=${action === "delete" ? "remove" : action.replaceAll("_", "-")}
          @click=${() => act(action)}>${icons[action]}${t(action)}</button>`) : html`
        <div class="db-text">${t("del_text")}</div>
        <div class="db-ops">
          <button class="btn cancel" @click=${close}>${t("cancel")}</button>
          <button class="btn del" @click=${() => act("confirm")}>${t("delete")}</button>
        </div>`}
    </div>`;
}
