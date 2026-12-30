import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

// 为每个子进程模拟独立的可执行文件路径和版本，隔离宿主机注册表。
const [state, executable, version] = process.argv.slice(2);
process.env.LOCALAPPDATA = state;
process.env.XDG_STATE_HOME = state;
process.env.FSEX_HTTP_PORT = "0";
process.pkg = {};
process.execPath = executable;
globalThis.__APP_VERSION__ = version;
const registry = path.join(state, "run.txt");
childProcess.spawnSync = (file, args) => {
  if (path.basename(file) !== "reg.exe" || args[0] !== "query") throw Error("unexpected query");
  if (!fs.existsSync(registry)) return { status: 1 };
  return { status: 0, stdout: Buffer.from("filesyncEX    REG_SZ    " + fs.readFileSync(registry, "utf8")) };
};
childProcess.execFileSync = (file, args) => {
  if (path.basename(file) !== "reg.exe" || args[0] !== "add") throw Error("unexpected write");
  fs.writeFileSync(registry, args[args.indexOf("/d") + 1]);
};
syncBuiltinESMExports();
const { launchPackaged, run } = await import("../../dist/index.js");
const server = await launchPackaged(run, { verbose: false });
if (server) {
  process.on("message", async action => {
    if (action === "stop") {
      await server.close();
      process.exit(0);
    }
  });
  process.send({ port: server.httpPort, root: process.cwd() });
} else process.exit(0);
