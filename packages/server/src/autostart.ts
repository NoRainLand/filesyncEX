import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";

const reg = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
const entry = ["HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "filesyncEX"];

function decode(data: Buffer): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data); }
  catch { return new TextDecoder("gbk").decode(data); }
}

/** 兼容旧版未加引号的路径。只接管本应用使用的独立 EXE 命令。 */
export function readAutostart(): string | undefined {
  const result = spawnSync(reg, ["query", ...entry], { windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) return undefined;
  const command = /^\s*filesyncEX\s+REG_SZ\s+(.+)$/im.exec(decode(result.stdout))?.[1]?.trim();
  if (!command || !/^(?:"[^"]+\.exe"|[^"]+\.exe)$/i.test(command)) {
    console.warn("[自启] 自定义启动命令，跳过自动更新");
    return undefined;
  }
  return command.replace(/^"|"$/g, "");
}

export function setAutostart(enabled: boolean): void {
  const args = enabled
    ? ["add", ...entry, "/t", "REG_SZ", "/d", '"' + process.execPath + '"', "/f"]
    : ["delete", ...entry, "/f"];
  try {
    execFileSync(reg, args, { stdio: "pipe", windowsHide: true });
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr;
    if (stderr?.length) throw new Error(decode(stderr).trim());
    throw error;
  }
}
