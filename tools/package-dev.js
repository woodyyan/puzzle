"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { buildCatalog } = require("./sync-content");
const { checkProject } = require("./check-miniprogram");
const root = path.resolve(__dirname, "..");
const output = path.join(root, "outputs/puzzle-wechat-dev.zip");
const core = spawnSync(process.execPath, [path.join(__dirname, "sync-all.js"), "--check"], { stdio: "inherit" });
if (core.status !== 0) process.exit(core.status || 1);
const check = checkProject();
if (check.errors.length) { console.error(check.errors.join("\n")); process.exit(1); }
if (fs.existsSync(output)) { console.error("开发包已存在，请先自行重命名保存旧版本：" + output); process.exit(1); }
const catalog = buildCatalog();
const files = ["index.html", "manifest.json", "sw.js", "vercel.json", ".vercelignore"];
for (const directory of ["shared", "tools", "tests", "wechat-client"]) {
  function add(relative) {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const item = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) add(item);
      else if (entry.isFile()) files.push(item);
      else throw new Error("不打包符号链接：" + item);
    }
  }
  add(directory);
}
files.push(...Object.keys(catalog.assets));
const zip = spawnSync("zip", ["-q", output, "-@"], { cwd: root, input: files.join("\n") + "\n", encoding: "utf8" });
if (zip.status !== 0) { console.error(zip.stderr || zip.error || "开发包打包失败"); process.exit(zip.status || 1); }
console.log("开发包已生成：" + output + "；" + files.length + "个文件，" + fs.statSync(output).size + "字节。小程序代码和图片服务目录分离。");
