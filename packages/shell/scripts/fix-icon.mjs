import rcedit from "rcedit";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [, , exePath, iconPath] = process.argv;
if (!exePath || !iconPath) { console.error("用法: node fix-icon.mjs <exe> <icon>"); process.exit(1); }

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, "../package.json"), "utf8"));
const version = pkgJson.version || "0.0.0";

const rceditOptions = {
  "version-string": {
    ProductName: "filesyncEX",
    FileDescription: "基于 Node 开发的局域网文件/文字同步工具",
    FileVersion: version,
    ProductVersion: version,
    OriginalFilename: `filesyncex-${version}.exe`,
    InternalName: `filesyncex-${version}.exe`,
    CompanyName: "unknownmothergoose",
    LegalCopyright: "Copyright © 2023-2025 NoRain",
  },
  "file-version": version,
  "product-version": version,
  icon: iconPath,
};

// Node 24 将 pkg 的四个数字放在 V8 快照中。按字段宽度匹配，并用文件总长验证布局。
const original = fs.readFileSync(exePath);
const fields = ["PAYLOAD_POSITION", "PAYLOAD_SIZE", "PRELUDE_POSITION", "PRELUDE_SIZE"];
const widths = fields.map(name => Buffer.byteLength(`// ${name} //`));
const numbers = [...original.toString("latin1").matchAll(/[0-9]+ +(?=\x00)/g)];
const layouts = [];
for (let i = 0; i + 4 <= numbers.length; i++) {
  const group = numbers.slice(i, i + 4);
  if (!group.every((match, index) => match[0].length === widths[index])) continue;
  const [offset, size, prelude, length] = group.map(match => Number(match[0]));
  if (offset > group[3].index && offset + size === prelude && prelude + length === original.length) {
    layouts.push({ group, offset, size });
  }
}
if (layouts.length !== 1) throw new Error("无法唯一确定 pkg 文件布局");
const { group, offset, size } = layouts[0];
const temporary = exePath + ".resources.exe";
fs.writeFileSync(temporary, original.subarray(0, offset), { flag: "wx" });
try {
  await rcedit(temporary, rceditOptions);
  const base = fs.readFileSync(temporary);
  for (const [index, value] of [[0, base.length], [2, base.length + size]]) {
    const field = group[index];
    const valueText = String(value).padEnd(widths[index]);
    if (valueText.length !== widths[index] || base.toString("latin1", field.index, field.index + widths[index]) !== field[0]) {
      throw new Error("资源编辑后 pkg 布局已变化");
    }
    base.write(valueText, field.index, "latin1");
  }
  fs.writeFileSync(temporary, base);
  fs.appendFileSync(temporary, original.subarray(offset));
  fs.renameSync(temporary, exePath);
} finally {
  fs.rmSync(temporary, { force: true });
}
