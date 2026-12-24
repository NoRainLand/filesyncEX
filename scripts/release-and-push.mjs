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
  const resume = process.argv[2] === "--resume";
  const head = git("rev-parse", "HEAD");
  const version = resume ? JSON.parse(git("show", "HEAD:package.json")).version : await chooseVersion(current);
  if (!version) return;
  const tag = `v${version}`;
  const ref = `refs/heads/${branch}`;
  const tagRef = `refs/tags/${tag}`;
  if (resume && (process.argv[3] !== head || !/^v[0-9]+[.][0-9]+[.][0-9]+$/.test(tag) ||
      git("log", "-1", "--format=%s") !== `chore: release ${tag}`)) {
    throw new Error("请切换到上次发布时的提交，并使用失败时提示的完整恢复命令。");
  }
  const localTag = git("tag", "--list", tag);
  if (localTag && (!resume || git("rev-parse", tagRef + "^{}") !== head)) {
    throw new Error(`本地标签 ${tag} 已被占用，请检查发布记录。`);
  }
  if (git("ls-remote", "--refs", "origin", tagRef)) {
    throw new Error(`标签 ${tag} 已存在，请检查发布记录。`);
  }
  run("git", "fetch", "--no-tags", "origin", ref);
  if (git("rev-list", "--count", "HEAD..FETCH_HEAD") !== "0") {
    throw new Error("远程分支有新提交，请先同步后再发布。");
  }
  const status = git("status", "--short");
  console.log(`推送到 origin/${branch}，发布标签 ${tag}。待推送的本地提交：`);
  console.log(git("log", "--oneline", "FETCH_HEAD..HEAD") || "（无）");
  if (resume) {
    console.log(`恢复发布已有提交 ${head}，跳过版本修改和提交步骤。`);
  } else {
    console.log("将更新版本和 README，并提交以下修改（?? 新文件仅包含发布脚本自身）：");
    console.log(status || "（无其他修改）");
  }
  const confirm = await rl.question(resume ? "确认恢复推送？[y/N] " : "确认提交并推送？[y/N] ");
  if (!/^y(es)?$/i.test(confirm.trim())) return console.log("已取消发布。");
  if (git("branch", "--show-current") !== branch || git("rev-parse", "HEAD") !== head ||
      git("status", "--short") !== status) {
    throw new Error("分支或工作区已变化，请重新运行。");
  }

  if (!resume) {
    run(process.execPath, "scripts/set-version.mjs", version);
    run(process.execPath, "scripts/check-release-version.mjs", tag);
    run("git", "add", "--", script);
    run("git", "commit", "-a", "-m", `chore: release ${tag}`);
  }
  const commit = git("rev-parse", "HEAD");
  try {
    if (!localTag) run("git", "tag", "-a", tag, commit, "-m", `Release ${tag}`);
    const tagObject = git("rev-parse", tagRef);
    if (git("rev-parse", tagObject + "^{}") !== commit) throw new Error("标签指向的提交已变化");
    run("git", "push", "--atomic", "origin", `${commit}:${ref}`, `${tagObject}:${tagRef}`);
  } catch (error) {
    console.error("发布提交已保留。解决错误后，可在当前分支执行以下命令继续发布");
    console.error(`pnpm run release --resume ${commit}`);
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
