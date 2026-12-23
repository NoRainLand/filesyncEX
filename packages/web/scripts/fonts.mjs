import { readFile, writeFile } from "node:fs/promises";
import subsetFont from "subset-font";

// 从界面词典构建常用字包。未覆盖的历史消息仍可按需载入完整字体。
const source = await readFile("src/i18n.ts", "utf8");
const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join("");
const characters = [...new Set((source + ascii).match(/[ -~\u3000-\u9fff\uff00-\uffef…↑↓·–—]/gu))].sort();
const original = await readFile("dist/fonts/SourceHanSerifCN-Medium.woff2");
const font = await subsetFont(original, characters.join(""), { targetFormat: "woff2" });
if (font.length >= original.length) throw Error("Font subset larger than original");
await writeFile("dist/fonts/ui-cn.woff2", font);
const ranges = characters.map(char => "U+" + char.codePointAt(0).toString(16)).join(",");
const html = await readFile("dist/index.html", "utf8");
const face = `@font-face{font-family:"Source Han Serif CN Medium";src:url("/fonts/ui-cn.woff2") format("woff2");font-display:swap;unicode-range:${ranges}}`;
await writeFile("dist/index.html", html.replace("</style>", face + "</style>"));
console.log(`UI 字体 ${characters.length} 字，${font.length} bytes`);
