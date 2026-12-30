import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { describe, it } from "./helpers/testkit.mjs";
import { compareVersions } from "../dist/launcher.js";

describe("打包应用", () => {
  it("按数字比较正式版本", () => {
    assert.ok(compareVersions("6.10.0", "6.9.9") > 0);
    assert.ok(compareVersions("6.8.12", "7.0.0") < 0);
    assert.equal(compareVersions("6.8.0", "6.8.0"), 0);
  });

  if (!process.getBuiltinModule?.("node:sqlite")) return;
  it("跨目录升级保留数据，拒绝降级和重复启动，按需复制保存目录", async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "fsex-app-"));
    const old = path.join(state, "旧目录");
    const current = path.join(state, "新版 app");
    const target = path.join(state, "复制后");
    const registry = path.join(state, "run.txt");
    const children = new Set();
    const start = (root, version) => new Promise((resolve, reject) => {
      const exe = path.join(root, "filesyncex-" + version + ".exe");
      const child = fork(new URL("./helpers/launcher.mjs", import.meta.url), [state, exe, version], { windowsHide: true });
      children.add(child);
      child.once("error", reject);
      child.once("exit", code => {
        children.delete(child);
        if (code !== 0) reject(new Error("启动失败 " + code));
        else resolve(null);
      });
      child.once("message", info => resolve({ ...info, child, exe, base: "http://127.0.0.1:" + info.port }));
    });
    async function stop(child) {
      if (!children.has(child)) return;
      const exit = once(child, "exit");
      child.send("stop");
      await exit;
    }
    async function change(app, directory, copy) {
      const { token } = await (await fetch(app.base + "/api/auth")).json();
      const response = await fetch(app.base + "/api/sys/save-path", {
        method: "POST", headers: { "X-FSEX-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({ directory, copy }),
      });
      return response.status;
    }
    try {
      fs.mkdirSync(old);
      fs.mkdirSync(current);
      fs.writeFileSync(path.join(old, "serverConfig.json"), JSON.stringify({ historyLimit: 83, dataDir: "./store" }));
      const first = await start(old, "7.0.0");
      assert.equal(fs.existsSync(registry), false);
      const body = Buffer.from("saved before upgrade");
      const upload = await fetch(first.base + "/api/upload/direct?name=activity.txt", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
      const { msg } = await upload.json();
      fs.writeFileSync(registry, first.exe);
      const next = await start(current, "7.1.0");
      assert.equal(next.root, old);
      assert.equal(await start(old, "7.0.0"), null);
      assert.equal(await start(old, "7.1.0"), null);
      if (process.platform === "win32") assert.equal(fs.readFileSync(registry, "utf8"), '"' + next.exe + '"');
      assert.equal(await change(next, "relative"), 400);
      assert.equal(await change(next, old), 400);
      assert.equal(await change(next, current, "true"), 400);
      assert.equal(await change(next, target), 200);
      await stop(next.child);
      const copied = await start(current, "7.1.0");
      assert.equal(copied.root, target);
      assert.equal(JSON.parse(fs.readFileSync(path.join(target, "serverConfig.json"))).historyLimit, 83);
      const history = await (await fetch(copied.base + "/api/msgs")).json();
      assert.ok(history.some(item => item.id === msg.id));
      assert.equal(await (await fetch(copied.base + msg.file.url)).text(), body.toString());
      assert.equal(await change(copied, old, false), 200);
      await stop(copied.child);
      const restored = await start(current, "7.1.0");
      assert.equal(restored.root, old);
      assert.equal(await (await fetch(restored.base + msg.file.url)).text(), body.toString());
      assert.equal(await change(restored, current), 200);
      fs.writeFileSync(path.join(current, "keep.txt"), "preserve");
      await stop(restored.child);
      const fallback = await start(current, "7.1.0");
      assert.equal(fallback.root, old);
      assert.equal(fs.readFileSync(path.join(current, "keep.txt"), "utf8"), "preserve");
    } finally {
      for (const child of children) await stop(child);
      fs.rmSync(state, { recursive: true, force: true });
    }
  });
});
