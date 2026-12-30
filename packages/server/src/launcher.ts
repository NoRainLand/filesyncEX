import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SqliteLike } from "@filesyncex/core";
import { readAutostart, setAutostart } from "./autostart.js";
import { loadConfig } from "./config.js";
import { prepareSavePath, validateSavePath, type SaveChange } from "./savePath.js";
import { APP_VERSION } from "./version.js";
import type { RunOptions, RunResult } from "./index.js";

interface Instance {
  root: string;
  dataDir: string;
  pid: number;
  port: number;
  version: string;
  exe: string;
}

// 与发布脚本相同，正式版本号由三段非负整数组成。
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    if (!/^\d+\.\d+\.\d+$/.test(value)) throw new Error("无法比较应用版本：" + value);
    return value.split(".").map(Number);
  };
  const left = parse(a);
  const right = parse(b);
  for (const [i, part] of left.entries()) {
    if (part !== right[i]) return part - right[i]!;
  }
  return 0;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function lockOwner(dataDir: string): number | undefined {
  const file = path.join(dataDir, ".instance.lock");
  if (!fs.existsSync(file)) return;
  const pid = Number(fs.readFileSync(file, "utf8"));
  if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) return pid;
}

async function handover(previous: Instance): Promise<boolean> {
  const base = "http://127.0.0.1:" + previous.port;
  const request = async (route: string, init?: RequestInit) => {
    const send = () => fetch(base + route, { ...init, redirect: "error", signal: AbortSignal.timeout(4000) });
    let response = await send();
    if (route === "/api/sys/shutdown" && response.status === 409) {
      console.log("[实例] 正在传输或备份，等待旧版空闲");
      for (let i = 0; i < 30 && response.status === 409; i++) {
        await response.body?.cancel();
        await delay(1000);
        response = await send();
      }
    }
    if (!response.ok) throw new Error("接管失败 " + route + " HTTP " + response.status + "，请等待传输完成或手动退出旧应用");
    return response.json();
  };
  const health = await request("/api/health");
  if (health.name !== "filesyncEX" || health.appPid !== previous.pid || health.version !== previous.version) {
    throw new Error("运行实例身份不匹配，请先关闭旧应用");
  }
  console.log("[实例] 正在运行", health.version, previous.exe, "当前启动", APP_VERSION, process.execPath);
  if (compareVersions(APP_VERSION, health.version) <= 0) {
    console.log("[实例] 已有相同或更高版本，本次启动退出");
    return false;
  }
  console.log("[实例] 高版本接管，等待旧版保存数据并退出");
  const { token } = await request("/api/auth");
  const headers = { "X-FSEX-Token": token, "Content-Type": "application/json" };
  await request("/api/sys/shutdown", { method: "POST", headers, body: JSON.stringify({ upgrade: APP_VERSION, pid: previous.pid }) });
  for (let i = 0; i < 150; i++) {
    if (!alive(previous.pid)) return true;
    await delay(100);
  }
  throw new Error("旧版尚未退出，已停止接管");
}

// 单用户启动事务跨进程串行化版本判断、关闭旧实例、目录迁移和新实例登记。
export async function launchPackaged(start: (options: RunOptions) => Promise<RunResult>, options: RunOptions): Promise<RunResult | undefined> {
  const windows = process.platform === "win32";
  const home = windows ? process.env.LOCALAPPDATA ?? os.homedir() : process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state");
  const stateDir = path.resolve(home, "filesyncEX");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = process.getBuiltinModule!("node:sqlite") as { DatabaseSync: new (file: string) => SqliteLike };
  const stateFile = path.join(stateDir, "launcher.db");
  const db = new DatabaseSync(stateFile);
  let server: RunResult | undefined;
  try {
    db.exec("PRAGMA busy_timeout=30000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS app (id INTEGER PRIMARY KEY, instance TEXT, pending TEXT)");
    const row = db.prepare("SELECT instance, pending FROM app WHERE id=1").get() as { instance: string; pending?: string } | undefined;
    const saved: Instance | undefined = row && JSON.parse(row.instance);
    let startup: string | undefined;
    if (windows) {
      try {
        startup = readAutostart();
        console.log("[自启]", startup ?? "未设置，保持关闭");
      } catch (error) { console.warn("[自启] 查询失败", error); }
    }
    if (saved && saved.pid !== process.pid && lockOwner(saved.dataDir) === saved.pid) {
      if (!await handover(saved)) return;
    }
    let root = saved?.root ?? path.dirname(process.execPath);
    console.log("[目录] 使用配置根目录", root);
    if (!fs.existsSync(root)) throw new Error("原目录不可用，请检查磁盘：" + root);
    if (row?.pending) {
      const change: SaveChange = JSON.parse(row.pending);
      try {
        if (lockOwner(loadConfig({}, root).dataDir)) throw new Error("原数据目录仍有程序使用");
        console.log("[目录]", change.copy ? "复制配置和数据到" : "切换到", change.directory);
        root = prepareSavePath(root, change);
        console.log("[目录] 已切换配置根目录", root);
      } catch (error) { console.warn("[目录] 迁移失败，继续使用原目录", error); }
    }
    process.chdir(root);
    const setSavePath = (directory: string, copy: boolean) => {
      const change = validateSavePath(root, directory, copy);
      const state = new DatabaseSync(stateFile);
      try {
        state.prepare("UPDATE app SET pending=? WHERE id=1").run(JSON.stringify(change));
      } finally { state.close?.(); }
      console.log("[目录] 下次启动时", copy ? "复制并切换到" : "直接切换到", change.directory);
      return change.directory;
    };
    server = await start({ ...options, setSavePath });
    const instance: Instance = { root, dataDir: server.dataDir, version: APP_VERSION, exe: process.execPath, pid: process.pid, port: server.httpPort };
    db.prepare("INSERT OR REPLACE INTO app (id, instance, pending) VALUES (1, ?, NULL)").run(JSON.stringify(instance));
    db.exec("COMMIT");
    console.log("[实例] 已启动", APP_VERSION, process.execPath, "PID", process.pid);
    if (startup && path.relative(startup, process.execPath)) {
      try {
        if (readAutostart() === startup) {
          setAutostart(true);
          console.log("[自启] 已更新到", process.execPath);
        } else console.log("[自启] 启动期间设置已改变，沿用最新设置");
      } catch (error) { console.warn("[自启] 更新失败", error); }
    }
    return server;
  } catch (error) {
    await server?.close();
    throw error;
  } finally {
    db.close?.();
  }
}
