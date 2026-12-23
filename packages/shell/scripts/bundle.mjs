/**
 * 服务端 bundle 步骤：ESM → 单文件 CJS（pkg 无法对 ESM/import.meta 生成 bytecode，必须先 bundle）。
 *
 * 为什么单独一个脚本（而不是在 package.mjs 里拼命令行字符串）：
 *  `--define:__APP_VERSION__=<版本>` 的值必须是**合法 JSON 字符串字面量**（要带引号），
 *  而命令行里的引号会被 shell 吃掉（Windows cmd / POSIX sh 都会剥外层引号）→
 *  esbuild 报 `Invalid define value (must be an entity name or valid JSON syntax): 6.2.0`，打包直接失败。
 *  使用 esbuild 的 JS API 传递 define，由 esbuild 选择当前平台的可执行文件。
 *
 * 用法：node scripts/bundle.mjs        （在 packages/shell 下运行；package.mjs 会调用）
 *   - 版本号取自仓库根 package.json 的 version（与产物名/health/banner 同一来源）
 *   - 产物 packages/shell/dist/bundle.cjs，并校验版本号确实内联进产物
 */
import { buildSync } from "esbuild";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const shellDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(shellDir, "../..");
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version ?? "0.0.0";
const outFile = path.join(shellDir, "dist", "bundle.cjs");

const options = {
  absWorkingDir: shellDir,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  logLevel: "warning",
};
buildSync({
  ...options,
  entryPoints: ["src/index.ts"],
  outfile: outFile,
  external: ["better-sqlite3"],
  define: { "import.meta.url": "undefined", __APP_VERSION__: JSON.stringify(version) },
});

// 兜底校验：产物里必须真的内联了版本号（防止 define 因引号/参数问题静默失效）
const bundled = fs.readFileSync(outFile, "utf8");
if (!bundled.includes(`"${version}"`)) {
  console.error(`✘ bundle 内未找到内联版本号 "${version}"：--define 未生效`);
  process.exit(1);
}
console.log(`   ✔ 已内联版本号 ${version}（bundle.cjs ${(bundled.length / 1024).toFixed(0)}KB）`);

for (const name of ["audio", "snapshot"]) {
  buildSync({
    ...options,
    entryPoints: [`../server/src/${name}.worker.ts`],
    outfile: `dist/${name}.worker.cjs`,
    minify: true,
  });
}
