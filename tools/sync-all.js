"use strict";

const path = require("node:path");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const Config = require("../wechat-client/config");
const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--check")) {
  console.error("仅支持 --check");
  process.exit(1);
}
for (const tool of ["sync-core.js", "sync-content.js"]) {
  const result = spawnSync(process.execPath, [path.join(__dirname, tool)].concat(args), { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status || 1);
}
if (Config.resourceMode === "packaged") {
  const python = process.env.PUZZLE_PYTHON || path.join(process.env.HOME, ".workbuddy/binaries/python/envs/default/bin/python");
  if (!fs.existsSync(python)) {
    console.error("缺少包含Pillow的Python环境，请设置PUZZLE_PYTHON后同步发布图片。");
    process.exit(1);
  }
  const result = spawnSync(python, [path.join(__dirname, "sync-packaged-assets.py")].concat(args), { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status || 1);
  const preview = spawnSync(process.execPath, [path.join(__dirname, "sync-preview.js")].concat(args), { stdio: "inherit" });
  if (preview.status !== 0) process.exit(preview.status || 1);
}
