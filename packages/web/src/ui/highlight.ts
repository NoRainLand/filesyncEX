import { until } from "lit/directives/until.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";

export function renderCode(code: string, lang: string): unknown {
  const highlighted = import("./prism.js").then(module => unsafeHTML(module.highlightCode(code, lang))).catch(() => code);
  return until(highlighted, code);
}
