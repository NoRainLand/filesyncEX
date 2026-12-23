/**
 * 打包脚本（纯 JS）：依次构建 protocol→core→server→web→shell，再运行 pkg 生成可执行文件。
 * 产物：release/filesyncex-<版本号>.exe（Windows x64）或 filesyncex-<版本号>-linux-x64（Linux）。
 * 平台：默认按当前系统；`FSEX_TARGET=linux` 或 `--linux` 强制 Linux。
 */
import { execSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const shellDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(shellDir, "../..");
const run = (cmd, cwd) => execSync(cmd, { cwd, stdio: "inherit" });
// 产物带版本号：Windows filesyncex-<version>.exe / Linux filesyncex-<version>-linux-x64（版本取根 package.json）
const isLinux = process.argv.includes("--linux") || process.env.FSEX_TARGET === "linux" || process.platform === "linux";
const pkgTarget = isLinux ? "node24-linux-x64" : "node24-win-x64";
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const version = rootPkg.version || "0.0.0";
const exeName = isLinux ? `filesyncex-${version}-linux-x64` : `filesyncex-${version}.exe`;

/** 混淆压缩开关：打包（本脚本）默认开启——用 esbuild --minify 做局部变量改名 + 去空白/注释 + 语法压缩。
 *  普通开发构建（pnpm build / vite dev / tsc）不经本脚本，天然不混淆。
 *  手动关闭：FSEX_OBFUSCATE=0|false|no|off */
const obfuscate = !/^(0|false|no|off)$/i.test(process.env.FSEX_OBFUSCATE ?? "1");
console.log(`▶ 混淆压缩：${obfuscate ? "开启（FSEX_OBFUSCATE=0 可关闭）" : "关闭（FSEX_OBFUSCATE=1 可开启）"}`);

/** 用 esbuild --minify 混淆压缩单个文件并原地替换（先写临时文件再改名，避免读写冲突）。
 *  format：node CJS 产物传 "cjs"；web ESM 产物传 "esm"；auto 按源码推断。 */
function minifyFile(file, format = "auto") {
  const tmp = `${file}.minify.tmp`;
  const fmt = format === "auto" ? "" : `--format=${format}`;
  run(`pnpm exec esbuild ${JSON.stringify(file)} --minify ${fmt} --outfile=${JSON.stringify(tmp)} --log-level=warning`, shellDir);
  const before = fs.statSync(file).size;
  const after = fs.statSync(tmp).size;
  if (after >= before) {
    fs.unlinkSync(tmp);
    return;
  }
  fs.renameSync(tmp, file);
  console.log(`   ✔ 混淆 ${path.basename(file)}：${(before / 1024).toFixed(0)}KB → ${(after / 1024).toFixed(0)}KB`);
}

if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("打包请使用 Node.js 24 或更新版本");

// 同步根目录 fonts/ 到 web/public/fonts（@font-face 引用的字体，Vite 复制进 dist 打包进 exe）
console.log("▶ 同步 fonts/ → web/public/fonts");
{
  const srcFonts = path.join(root, "fonts");
  const dstFonts = path.join(root, "packages", "web", "public", "fonts");
  fs.mkdirSync(dstFonts, { recursive: true });
  if (fs.existsSync(srcFonts)) {
    for (const f of fs.readdirSync(srcFonts)) {
      const s = path.join(srcFonts, f);
      if (fs.statSync(s).isFile()) fs.copyFileSync(s, path.join(dstFonts, f));
    }
    console.log("   已同步:", fs.readdirSync(srcFonts).filter((f) => fs.statSync(path.join(srcFonts, f)).isFile()).join(", "));
  } else {
    console.log("   (fonts/ 目录不存在，跳过)");
  }
}

run("pnpm build", root);
// web 产物混淆：对 dist/assets/*.js 逐个 esbuild --minify（index.html / 字体等静态资源不动）
if (obfuscate) {
  const webAssets = path.join(root, "packages", "web", "dist", "assets");
  const jsFiles = fs.existsSync(webAssets)
    ? fs.readdirSync(webAssets).filter((f) => f.endsWith(".js")).map((f) => path.join(webAssets, f))
    : [];
  if (jsFiles.length === 0) console.warn("   ⚠ 未找到 web dist/assets/*.js（web 构建产物异常？）");
  console.log(`▶ 混淆前端 assets（${jsFiles.length} 个 JS）`);
  for (const f of jsFiles) minifyFile(f, "esm");
}

const outDir = path.resolve(root, process.env.FSEX_OUTPUT_DIR || "release");
fs.mkdirSync(outDir, { recursive: true });

// ESM → 单文件 CJS bundle（pkg 无法对 import.meta/ESM 生成 bytecode，需先 bundle）
// 具体逻辑见 scripts/bundle.mjs：用**参数数组**调用 esbuild（绕开 shell 引号），
// 并把根 package.json 的版本号通过 `--define:__APP_VERSION__` 内联进产物（/api/health 与 banner 自动跟随）。
console.log("▶ esbuild bundle（ESM → 单文件 CJS）");
run("node scripts/bundle.mjs", shellDir);
if (obfuscate) {
  console.log("▶ 混淆后端 bundle.cjs（esbuild --minify）");
  minifyFile(path.join(shellDir, "dist", "bundle.cjs"), "cjs");
}

// rcedit 修改应用 icon / 版本信息：在 pkg 打包之后执行（fix-icon.mjs 会 rcedit 改资源，
// 然后把从原 exe 提取的 pkg payload+prelude 重新拼回并更新 PAYLOAD_POSITION/PRELUDE_POSITION，
// 避免破坏 pkg 快照。直接修补 fetched 会被 pkg 完整性校验覆盖，无效。）

// pkg 只扫描已合并的入口，避免从工作区依赖再次收录整套 server 和解码库。
const pkgConfig = path.join(shellDir, "dist", "pkg.json");
fs.writeFileSync(pkgConfig, JSON.stringify({
  name: "filesyncex", version, license: rootPkg.license,
  pkg: { assets: ["../../web/dist/**/*", "*.worker.cjs"] },
}));
console.log(`▶ pkg 打包（${pkgTarget}，Brotli 压缩）`);
run(`pnpm exec pkg ${JSON.stringify(path.join(shellDir, "dist/bundle.cjs"))} --compress Brotli --no-bytecode --public --targets ${pkgTarget} --output ${JSON.stringify(path.join(outDir, exeName))} --config ${JSON.stringify(pkgConfig)}`, shellDir);

// 打包后修补 icon / 版本信息（保留 pkg payload）——仅 Windows（rcedit 只支持 PE 资源）
if (isLinux) {
  console.log("⏭ Linux 跳过 rcedit（无 PE 资源，产物为 ELF 二进制）");
} else {
  console.log("▶ rcedit 修改 icon / 版本信息（并恢复 pkg payload）");
  {
    const exe = path.join(outDir, exeName);
    if (fs.existsSync(exe) && fs.existsSync(path.join(root, "FS.ico"))) {
      run(`node scripts/fix-icon.mjs ${JSON.stringify(exe)} ${JSON.stringify(path.join(root, "FS.ico"))}`, shellDir);
    } else {
      console.warn("   ⚠ 未找到 exe 或 FS.ico，跳过 icon 修补");
    }
  }
}

console.log("✔ 打包完成：", path.join(outDir, exeName));
