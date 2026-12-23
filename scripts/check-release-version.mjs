#!/usr/bin/env node
import fs from "node:fs";
const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME ?? "";
const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
const expected = "v" + version;
if (!/^v\d+\.\d+\.\d+$/.test(tag)) { console.error("Release 标签格式应为 v6.7.1"); process.exit(1); }
if (tag !== expected) { console.error("Release 标签与 package.json 版本不一致，应使用 " + expected); process.exit(1); }
console.log("Release 版本校验通过：" + tag);
