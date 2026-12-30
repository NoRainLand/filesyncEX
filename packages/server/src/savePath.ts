import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadConfig } from "./config.js";

export interface SaveChange { directory: string; copy: boolean }

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

export function validateSavePath(root: string, directory: string, copy: boolean): SaveChange {
  if (!path.isAbsolute(directory) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(directory))) {
    throw new Error("请指定本机绝对路径");
  }
  const target = path.resolve(directory);
  if (path.relative(root, target) === "") throw new Error("当前已在使用此目录");
  if (target === path.parse(target).root) throw new Error("请选择独立的应用目录");
  const cfg = loadConfig({}, root);
  let ancestor = target;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error("目标磁盘不可用");
    ancestor = parent;
  }
  const actual = path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, target));
  for (const dir of [cfg.dataDir, cfg.uploadDir]) {
    if (fs.existsSync(dir) && contains(fs.realpathSync(dir), actual)) throw new Error("目标不能位于原数据目录内");
  }
  if (fs.existsSync(target)) {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error("请选择实际目录，不能使用符号链接");
    const files = fs.readdirSync(target);
    if (copy && files.length) throw new Error("复制时请选择空目录，以免覆盖已有文件");
  }
  fs.accessSync(ancestor, fs.constants.W_OK);
  return { directory: target, copy };
}

/** 仅在上一个实例关闭后执行。先在同一磁盘准备完整副本，再切换目录。 */
export function prepareSavePath(root: string, change: SaveChange): string {
  const { directory, copy } = validateSavePath(root, change.directory, change.copy);
  if (!copy) {
    fs.mkdirSync(directory, { recursive: true });
    return directory;
  }
  const cfg = loadConfig({}, root);
  const configFile = path.join(root, "serverConfig.json");
  const settings = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, "utf8")) : {};
  settings.dataDir = "./data";
  delete settings.uploadDir;
  delete settings.dbFile;
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  const stage = path.join(path.dirname(directory), ".filesyncex-" + randomUUID());
  fs.mkdirSync(stage);
  try {
    const data = path.join(stage, "data");
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(stage, "serverConfig.json"), JSON.stringify(settings, null, 2));
    if (cfg.store === "sqlite") {
      for (const suffix of ["", "-wal", "-journal"]) {
        if (suffix && !fs.existsSync(cfg.dbFile + suffix)) continue;
        fs.copyFileSync(cfg.dbFile + suffix, path.join(data, "filesync.db" + suffix));
      }
    }
    fs.cpSync(cfg.uploadDir, path.join(data, "uploads"), {
      recursive: true,
      filter: file => {
        if (fs.lstatSync(file).isSymbolicLink()) throw new Error("附件目录包含符号链接，无法安全复制：" + file);
        return true;
      },
    });
    const existed = fs.existsSync(directory);
    if (existed) fs.rmdirSync(directory); // 仅能移除仍为空的目录
    try { fs.renameSync(stage, directory); }
    catch (error) {
      if (existed && !fs.existsSync(directory)) fs.mkdirSync(directory);
      throw error;
    }
    return directory;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
