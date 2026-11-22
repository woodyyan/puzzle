"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const root = path.resolve(__dirname, "..");
const sourceRoot = path.join(root, "wechat-client");
const releaseRoot = path.join(root, "wechat-release");
const SOURCE_LIMIT = 500;
const SOURCE_TARGET = 490;
const PACKAGE_LIMIT = 2 * 1024 * 1024;
const TOTAL_LIMIT = 20 * 1024 * 1024;
const GROUP_COUNT = 10;
const KINDS = ["chapter", "game", "reader"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function generate() {
  const original = require(path.join(sourceRoot, "generated/packaged-assets.js"));
  const catalog = require(path.join(sourceRoot, "generated/catalog.js"));
  const manifest = fs.readFileSync(path.join(root, "manifest.json"));
  if (original.sourceHash !== sha256(manifest) || catalog.sourceHash !== original.sourceHash) throw new Error("请先同步主题内容和派生图片");
  const outputs = new Map();
  function put(relative, bytes) {
    if (!/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(relative) || relative.split("/").includes("..")) throw new Error("非法发布文件路径：" + relative);
    outputs.set(relative, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
  }
  function copy(relative) { put(relative, fs.readFileSync(path.join(sourceRoot, relative))); }
  for (const file of ["app.js", "config.js", "sitemap.json", "project.config.json", "generated/catalog.js", "generated/puzzle-core.js"]) copy(file);
  for (const entry of fs.readdirSync(path.join(sourceRoot, "utils"), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".js")) copy("utils/" + entry.name);
  }
  for (const kind of ["home", ...KINDS]) for (const ext of ["js", "wxml", "wxss", "json"]) copy("pages/" + kind + "/index." + ext);
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
    if (entry.isFile() && /^\.wbapp_[A-Za-z0-9_-]+\.privacy\.json$/.test(entry.name)) copy(entry.name);
  }
  const baseStyles = fs.readFileSync(path.join(sourceRoot, "app.wxss"), "utf8");
  put("app.wxss", KINDS.map((kind) => '@import "pages/' + kind + '/index.wxss";').join("\n") + "\n" + baseStyles);
  const groups = Array.from({ length: GROUP_COUNT }, (_, index) => ({
    name: "g" + String(index + 1).padStart(2, "0"), root: "groups/g" + String(index + 1).padStart(2, "0"), themeIds: [], bytes: 0
  }));
  const themeSizes = catalog.themes.map((theme) => ({
    tid: theme.id,
    bytes: theme.pages.reduce((sum, page) => sum + original.assets[page.img].bytes, 0)
  })).sort((a, b) => b.bytes - a.bytes || a.tid.localeCompare(b.tid));
  for (const theme of themeSizes) {
    const group = groups.reduce((best, next) => next.bytes < best.bytes ? next : best);
    group.themeIds.push(theme.tid);
    group.bytes += theme.bytes;
  }
  const themeOrder = catalog.themes.map((theme) => theme.id);
  groups.forEach((group) => group.themeIds.sort((a, b) => themeOrder.indexOf(a) - themeOrder.indexOf(b)));
  const mapping = {
    schemaVersion: 1, sourceHash: original.sourceHash, transform: original.transform,
    assets: {}, covers: original.covers, packages: {}, groups: {}, packageBytes: {}
  };
  for (const group of groups) {
    const pages = KINDS.map((kind) => "pages/" + kind + "/index");
    mapping.groups[group.name] = { root: group.root, themeIds: group.themeIds, pages };
    for (const tid of group.themeIds) mapping.packages[tid] = { root: group.root, name: group.name, pages };
    for (const kind of KINDS) {
      const base = group.root + "/pages/" + kind + "/index";
      put(base + ".js", "// Generated grouped page; keep shared logic in utils.\nconst createPage = require('../../../../utils/" + kind + "-page');\nPage(createPage(undefined, " + JSON.stringify(group.root) + "));\n");
      put(base + ".wxml", '<include src="../../../../pages/' + kind + '/index.wxml" />\n');
      // WXSS is optional: the page styles are imported once by app.wxss.
      put(base + ".json", fs.readFileSync(path.join(sourceRoot, "pages/" + kind + "/index.json")));
    }
  }
  for (const theme of catalog.themes) {
    const group = mapping.packages[theme.id];
    for (const page of theme.pages) {
      const asset = original.assets[page.img];
      const bytes = fs.readFileSync(path.join(sourceRoot, asset.path));
      if (bytes.length !== asset.bytes || sha256(bytes) !== asset.hash || sha256(fs.readFileSync(path.join(root, page.img))) !== asset.sourceHash) throw new Error("图片源与派生数据不一致：" + page.img);
      const name = path.posix.basename(asset.path);
      const relative = group.root + "/images/" + theme.id + "/" + name;
      mapping.assets[page.img] = Object.assign({}, asset, { path: relative });
      put(relative, bytes);
    }
    copy(original.covers[theme.id]);
  }
  for (const group of groups) {
    const bytes = [...outputs].filter(([file]) => file.startsWith(group.root + "/")).reduce((sum, [, data]) => sum + data.length, 0);
    if (bytes > PACKAGE_LIMIT) throw new Error("分包超过2MiB：" + group.name + "=" + bytes);
    mapping.packageBytes[group.name] = bytes;
  }
  mapping.contentVersion = sha256(JSON.stringify(mapping)).slice(0, 16);
  put("generated/packaged-assets.js", "// Generated grouped preview resource map; do not edit.\nmodule.exports = " + JSON.stringify(mapping, null, 2) + ";\n");
  const app = JSON.parse(fs.readFileSync(path.join(sourceRoot, "app.json"), "utf8"));
  app.subPackages = groups.map((group) => ({ root: group.root, name: group.name, pages: mapping.groups[group.name].pages }));
  app.lazyCodeLoading = "requiredComponents";
  put("app.json", JSON.stringify(app, null, 2) + "\n");
  const mainBytes = [...outputs].filter(([file]) => !file.startsWith("groups/")).reduce((sum, [, bytes]) => sum + bytes.length, 0);
  const totalBytes = [...outputs.values()].reduce((sum, bytes) => sum + bytes.length, 0);
  if (outputs.size > SOURCE_TARGET || outputs.size > SOURCE_LIMIT) throw new Error("预览源文件超过安全预算：" + outputs.size);
  if (mainBytes > PACKAGE_LIMIT || totalBytes > TOTAL_LIMIT) throw new Error("发布包大小超过预算");
  return { outputs, sourceFileCount: outputs.size, mainBytes, totalBytes, groupCount: groups.length, themeCount: catalog.themes.length, imageCount: Object.keys(mapping.assets).length };
}

function filesIn(directory) {
  const files = [];
  if (!fs.existsSync(directory)) return files;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error("发布目录不允许符号链接：" + file);
    if (entry.isDirectory()) files.push(...filesIn(file));
    else if (entry.isFile()) files.push(file);
  }
  return files;
}

function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--check")) throw new Error("仅支持 --check");
  const check = args.includes("--check");
  const result = generate();
  const actual = filesIn(releaseRoot);
  const extras = actual.map((file) => path.relative(releaseRoot, file).replace(/\\/g, "/")).filter((file) => !result.outputs.has(file));
  if (extras.length) throw new Error("发布目录包含非运行文件，请先人工保留到目录外；不会自动删除：" + extras.join(", "));
  for (const [relative, bytes] of result.outputs) {
    const file = path.join(releaseRoot, relative);
    if (fs.existsSync(file) && fs.readFileSync(file).equals(bytes)) continue;
    if (check) throw new Error("发布源未同步：" + relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  if (filesIn(releaseRoot).length !== result.sourceFileCount) throw new Error("发布目录实际文件计数不一致");
  console.log("预览发布源" + (check ? "检查通过" : "已生成") + "：" + result.sourceFileCount + "/500文件，" + result.themeCount + "主题，" + result.imageCount + "张关卡图，" + result.groupCount + "分包；主包=" + result.mainBytes + "，总包=" + result.totalBytes + "字节。开发目录和原图不删除。");
}

module.exports = { generate, filesIn, SOURCE_LIMIT, SOURCE_TARGET, releaseRoot };
if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
