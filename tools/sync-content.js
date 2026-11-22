"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const root = path.resolve(__dirname, "..");
const output = path.join(root, "wechat-client/generated/catalog.js");

function hash(bytes, algorithm = "sha256") {
  return crypto.createHash(algorithm).update(bytes).digest("hex");
}

function buildCatalog() {
  const source = fs.readFileSync(path.join(root, "manifest.json"), "utf8");
  const manifest = JSON.parse(source);
  const assets = {};
  const identifiers = new Set();
  if (!Array.isArray(manifest.themes) || !manifest.themes.length) throw new Error("内容清单缺少主题");
  const themes = manifest.themes.map((theme) => {
    if (!theme.id || identifiers.has(theme.id)) throw new Error("主题ID缺失或重复");
    identifiers.add(theme.id);
    if (!Array.isArray(theme.pages) || !theme.pages.length) throw new Error("主题缺少关卡：" + theme.id);
    const pages = theme.pages.map((page, index) => {
      if (!Number.isInteger(page.c) || !Number.isInteger(page.r) || page.c < 3 || page.r < 3) throw new Error("无效网格：" + theme.id);
      return Object.assign({}, page, { id: page.id || theme.id + "/" + String(index + 1).padStart(2, "0") });
    });
    const refs = [theme.cover].concat(pages.map((page) => page.img));
    for (const asset of refs) {
      if (typeof asset !== "string" || !/^images\/[a-zA-Z0-9/_-]+\.webp$/.test(asset)) throw new Error("不支持的资源路径：" + asset);
      if (!assets[asset]) {
        const bytes = fs.readFileSync(path.join(root, asset));
        if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") throw new Error("图像不是WebP：" + asset);
        assets[asset] = { bytes: bytes.length, hash: hash(bytes), md5: hash(bytes, "md5") };
      }
    }
    return Object.assign({}, theme, { pages });
  });
  const payload = { schemaVersion: 1, themes, assets };
  payload.contentVersion = hash(JSON.stringify(payload)).slice(0, 16);
  payload.sourceHash = hash(source);
  return payload;
}

function serialize(catalog) {
  return "// Generated from manifest.json and images; do not edit.\nmodule.exports = " + JSON.stringify(catalog, null, 2) + ";\n";
}

function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--check")) throw new Error("仅支持 --check");
  const catalog = buildCatalog();
  const expected = serialize(catalog);
  const current = fs.existsSync(output) ? fs.readFileSync(output, "utf8") : null;
  if (args.includes("--check")) {
    if (current !== expected) throw new Error("小程序内容产物未同步，请运行 tools/sync-content.js");
  } else if (current !== expected) {
    fs.writeFileSync(output, expected);
  }
  console.log("内容同步" + (args.includes("--check") ? "检查通过" : "完成") + "：" + catalog.themes.length + "主题，" + catalog.themes.reduce((sum, theme) => sum + theme.pages.length, 0) + "关，版本 " + catalog.contentVersion);
}

module.exports = { buildCatalog, serialize };
if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
