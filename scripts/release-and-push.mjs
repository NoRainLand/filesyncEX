#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const script = "scripts/release-and-push.mjs";
const rl = createInterface({ input: process.stdin, output: process.stdout });

function git(...args) {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"],
  }).trimEnd();
}

function run(command, ...args) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

async function chooseVersion(current) {
  const [major, minor, patch] = current.split(".").map(Number);
  const suggested = `${major}.${minor}.${patch + 1}`;
  while (true) {
    const answer = await rl.question(`当前版本 ${current}，输入新版本（回车使用 ${suggested}，q 退出）> `);
    const version = (answer.trim() || suggested).replace(/^v/, "");
    if (version === "q") return;
    if (/^(0|[1-9][0-9]*)([.](0|[1-9][0-9]*)){2}$/.test(version)) {
      const parts = version.split(".").map(Number);
      const previous = [major, minor, patch];
      const index = parts.findIndex((value, i) => value !== previous[i]);
      if (index >= 0 && parts.every(Number.isSafeInteger) && parts[index] > previous[index]) return version;
    }
    console.log(`请输入高于 ${current} 的版本号，格式为 X.Y.Z。`);
  }
}

async function release() {
  const branch = git("branch", "--show-current");
  if (!branch) throw new Error("请先切换到要发布的分支。");
  const current = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const version = await chooseVersion(current);
  if (!version) return;
  const tag = `v${version}`;
  const ref = `refs/heads/${branch}`;
  const tagRef = `refs/tags/${tag}`;
  if (git("tag", "--list", tag) || git("ls-remote", "--refs", "origin", tagRef)) {
    throw new Error(`标签 ${tag} 已存在，请检查发布记录。`);
  }
  run("git", "fetch", "--no-tags", "origin", ref);
  if (git("rev-list", "--count", "HEAD..FETCH_HEAD") !== "0") {
    throw new Error("远程分支有新提交，请先同步后再发布。");
  }
  const status = git("status", "--short");
  const head = git("rev-parse", "HEAD");
  console.log(`推送到 origin/${branch}，发布标签 ${tag}。待推送的本地提交：`);
  console.log(git("log", "--oneline", "FETCH_HEAD..HEAD") || "（无）");
  console.log("将更新版本和 README，并提交以下修改（?? 新文件仅包含发布脚本自身）：");
  console.log(status || "（无其他修改）");
  const confirm = await rl.question("确认提交并推送？[y/N] ");
  if (!/^y(es)?$/i.test(confirm.trim())) return console.log("已取消发布。");
  if (git("branch", "--show-current") !== branch || git("rev-parse", "HEAD") !== head ||
      git("status", "--short") !== status) {
    throw new Error("分支或工作区已变化，请重新运行。");
  }

  run(process.execPath, "scripts/set-version.mjs", version);
  run(process.execPath, "scripts/check-release-version.mjs", tag);
  run("git", "add", "--", script);
  run("git", "commit", "-a", "-m", `chore: release ${tag}`);
  const commit = git("rev-parse", "HEAD");
  run("git", "tag", "-a", tag, commit, "-m", `Release ${tag}`);
  const push = ["push", "--atomic", "origin", `${commit}:${ref}`, tagRef];
  try {
    run("git", ...push);
  } catch (error) {
    console.error("本地提交和标签已保留。解决推送错误后可重试同一版本：");
    console.error("git " + push.join(" "));
    throw error;
  }
  console.log(`已推送 ${branch} 和 ${tag}，请在 GitHub → Actions → Build and Release 查看进度。`);
}

try {
  await release();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  rl.close();
}
