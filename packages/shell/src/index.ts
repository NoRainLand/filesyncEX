import fs from "node:fs";
import path from "node:path";
import { launchPackaged, run } from "@filesyncex/server";

/**
 * filesyncEX 可执行入口（最终被 pkg 打包为单个 exe）。
 * - 普通运行：node dist/index.js
 * - pkg 打包：静态资源从打包虚拟文件系统（/snapshot）读取
 */
/** 启动时打印的伪 3D 字符 logo（FS，沿用旧工程 filesync） */
const ASCII_ART = [
  "",
  "          _____                    _____",
  "         /\\    \\                  /\\    \\",
  "        /::\\    \\                /::\\    \\",
  "       /::::\\    \\              /::::\\    \\",
  "      /::::::\\    \\            /::::::\\    \\",
  "     /:::/\\:::\\    \\          /:::/\\:::\\    \\",
  "    /:::/__\\:::\\    \\        /:::/__\\:::\\    \\",
  "   /::::\\   \\:::\\    \\       \\:::\\   \\:::\\    \\",
  "  /::::::\\   \\:::\\    \\    ___\\:::\\   \\:::\\    \\",
  " /:::/\\:::\\   \\:::\\    \\  /\\   \\:::\\   \\:::\\    \\",
  "/:::/  \\:::\\   \\:::\\____\\/::\\   \\:::\\   \\:::\\____\\",
  "\\::/    \\:::\\   \\::/    /\\:::\\   \\:::\\   \\::/    /",
  " \\/____/ \\:::\\   \\/____/  \\:::\\   \\:::\\   \\/____/",
  "          \\:::\\    \\       \\:::\\   \\:::\\    \\",
  "           \\:::\\____\\       \\:::\\   \\:::\\____\\",
  "            \\::/    /        \\:::\\  /:::/    /",
  "             \\/____/          \\:::\\/:::/    /",
  "                               \\::::::/    /",
  "                                \\::::/    /",
  "                                 \\::/    /",
  "                                  \\/____/",
].join("\n");

async function main(): Promise<void> {
  console.log(ASCII_ART);
  const isPkg = !!(process as unknown as { pkg?: unknown }).pkg;
  const config: { webDir?: string; quiet?: boolean } = {};

  if (isPkg) {
    // 打包（hakobu）时把前端静态资源按 assets 打进快照，相对项目根（packages/shell）位于 `web/`；
    // bundle 产物在 `shell/index.js`，故 webDir = <snapshot>/shell/web。
    // 兼容旧 pkg 布局（web/dist）作为回退，避免路径假设变更时静默 404。
    const candidates = [path.join(__dirname, "../web"), path.join(__dirname, "../../web/dist")];
    config.webDir = candidates.find((p) => fs.existsSync(path.join(p, "index.html"))) ?? candidates[0];
    config.quiet = false;
  }

  const srv = isPkg ? await launchPackaged(run, { config }) : await run({ config });
  if (!srv) return;

  const shutdown = (): void => {
    void srv.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.resume();
}

main().catch((e: Error) => {
  console.error("[filesyncEX] 启动失败:", e.message);
  process.exit(1);
});
