"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHash } = require("node:crypto");
const TOOLS = path.resolve(__dirname, "../../tools");
const CHECKER_SOURCE = fs.readFileSync(path.join(TOOLS, "check-miniprogram.js"), "utf8");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const plain = (value) => JSON.parse(JSON.stringify(value));
const PAGE_KINDS = ["chapter", "game", "reader"];
const GROUP_PAGES = PAGE_KINDS.map((kind) => "pages/" + kind + "/index");

// 所有项目、原图、manifest 与 CLI fixture 均只存在内存，不写临时目录或工作树。
function fixture(specs = [{ name: "g01", themeIds: ["classic", "raccoon"] }, { name: "g02", themeIds: ["water"] }], root = "/fixture/project/wechat-release") {
  const files = new Map();
  function put(relative, value) {
    files.set(path.resolve(root, relative), Buffer.isBuffer(value) ? value : Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));
  }
  function remove(relative) { files.delete(path.resolve(root, relative)); }
  function directory(file) { return [...files.keys()].some((entry) => entry.startsWith(file + path.sep)); }
  const fixtureFs = {
    existsSync(file) { return files.has(file) || directory(file); },
    statSync(file) {
      if (!this.existsSync(file)) throw new Error("ENOENT：" + file);
      return { size: files.has(file) ? files.get(file).length : 0, isFile: () => files.has(file), isDirectory: () => directory(file) && !files.has(file) };
    },
    readFileSync(file, encoding) {
      if (!files.has(file)) throw new Error("ENOENT：" + file);
      return encoding ? files.get(file).toString(encoding) : Buffer.from(files.get(file));
    },
    readdirSync(file) {
      const names = new Set([...files.keys()].filter((entry) => entry.startsWith(file + path.sep)).map((entry) => entry.slice(file.length + 1).split(path.sep)[0]));
      return [...names].sort().map((name) => {
        const entry = path.join(file, name);
        return { name, isSymbolicLink: () => false, isDirectory: () => directory(entry) && !files.has(entry), isFile: () => files.has(entry) };
      });
    }
  };
  function loadChecker(args) {
    const module = { exports: {} };
    const localRequire = (name) => name === "node:fs" ? fixtureFs : require(name);
    const logs = [];
    const stderr = [];
    const process = { argv: ["node", "check-miniprogram.js", ...(args || [])], exitCode: 0 };
    if (args !== undefined) localRequire.main = module;
    const context = vm.createContext({ module, exports: module.exports, __dirname: TOOLS, require: localRequire, process, console: { log: (text) => logs.push(text), error: (text) => stderr.push(text) } });
    new vm.Script(CHECKER_SOURCE, { filename: "check-miniprogram.js" }).runInContext(context);
    return { checker: module.exports, logs, stderr, exitCode: process.exitCode };
  }
  const checker = loadChecker().checker;
  const app = {
    pages: ["pages/home/index", ...GROUP_PAGES],
    lazyCodeLoading: "requiredComponents",
    subPackages: specs.map((spec) => ({ name: spec.name, root: "groups/" + spec.name, pages: [...GROUP_PAGES] }))
  };
  const project = { compileType: "miniprogram", miniprogramRoot: "./", packOptions: { ignore: [{ type: "folder", value: "tests" }] } };
  const mapping = { schemaVersion: 1, sourceHash: sha256(Buffer.from("独立发布 fixture")), groups: {}, packages: {}, assets: {}, covers: {} };
  const jpeg = Buffer.from("JPEG fixture：只校验真实字节和摘要，不测试解码或编码参数");
  const original = Buffer.from("原始 WebP fixture 字节");
  function page(base, { optional = true, js = "Page({ onTap() {} });", wxml = '<button bindtap="onTap"/>' } = {}) {
    put(base + ".js", js);
    put(base + ".wxml", wxml);
    if (optional) { put(base + ".json", {}); put(base + ".wxss", "button { color: #333; }"); }
  }
  function addAsset(tid, index) {
    const asset = "images/" + tid + "/p" + String(index).padStart(2, "0") + ".webp";
    const imagePath = mapping.packages[tid].root + "/images/" + tid + "/p" + String(index).padStart(2, "0") + ".jpg";
    mapping.assets[asset] = { path: imagePath, themeId: tid, bytes: jpeg.length, hash: sha256(jpeg), sourceHash: sha256(original), sourceBytes: original.length, width: 320, height: 240 };
    put(imagePath, jpeg);
    return asset;
  }
  page("pages/home/index");
  for (const kind of PAGE_KINDS) {
    put("utils/" + kind + "-page.js", "module.exports = function(tid) { return { data: { tid }, onTap() { throw new Error('handler 不应执行'); }, onLoad() { throw new Error('生命周期不应执行'); } }; };");
    page("pages/" + kind + "/index", { js: "Page(require('../../utils/" + kind + "-page')());" });
  }
  put("app.wxss", PAGE_KINDS.map((kind) => '@import "pages/' + kind + '/index.wxss";').join("\n"));
  for (const spec of specs) {
    const group = { root: "groups/" + spec.name, themeIds: [...spec.themeIds], pages: [...GROUP_PAGES] };
    mapping.groups[spec.name] = group;
    for (const kind of PAGE_KINDS) {
      const base = group.root + "/pages/" + kind + "/index";
      page(base, { optional: false, js: "Page(require('../../../../utils/" + kind + "-page')());", wxml: '<include src="/pages/' + kind + '/index.wxml"/>' });
      put(base + ".json", {});
    }
    for (const tid of spec.themeIds) {
      mapping.packages[tid] = { root: group.root, name: spec.name, pages: [...GROUP_PAGES] };
      mapping.covers[tid] = "assets/covers/" + tid + ".jpg";
      put(mapping.covers[tid], jpeg);
      addAsset(tid, 1);
    }
  }
  put("tests/ignored.js", "const ignored = true;");
  function sync() {
    put("app.json", app);
    put("project.config.json", project);
    put("generated/packaged-assets.js", "module.exports = " + JSON.stringify(mapping) + ";");
  }
  function check(options = {}) { sync(); return plain(checker.checkProject(root, options)); }
  function runCli(args) { sync(); return loadChecker(args); }
  function sourceCount() { return [...files.keys()].filter((file) => file.startsWith(root + path.sep)).length; }
  function fillTo(count) {
    sync();
    assert.ok(sourceCount() <= count);
    for (let index = 0; sourceCount() < count; index++) put("tests/filler-" + index + ".bin", Buffer.alloc(0));
  }
  function manifest() {
    const themes = Object.keys(mapping.packages).map((tid) => ({ id: tid, pages: Object.entries(mapping.assets).filter(([, item]) => item.themeId === tid).map(([img]) => ({ img })) }));
    const bytes = Buffer.from(JSON.stringify({ themes }));
    put("../manifest.json", bytes);
    for (const asset of Object.keys(mapping.assets)) put("../" + asset, original);
    mapping.sourceHash = sha256(bytes);
    return { themes, bytes };
  }
  sync();
  return { root, files, put, remove, app, project, mapping, jpeg, original, page, addAsset, check, checker, runCli, sourceCount, fillTo, manifest };
}

function expectError(result, pattern) {
  assert.ok(result.errors.some((error) => pattern.test(error)), JSON.stringify(result.errors));
}

function firstAsset(f) { return Object.keys(f.mapping.assets)[0]; }

function numericPages(f) {
  for (const group of Object.values(f.mapping.groups)) group.pages = GROUP_PAGES.length;
  for (const pack of Object.values(f.mapping.packages)) pack.pages = GROUP_PAGES.length;
}

test("同组多主题共享三个页面，封面按主题而非分包 name 核验，主包四页仍保留四文件", () => {
  const f = fixture();
  const result = f.check({ enforceSourceLimit: true });
  assert.deepEqual(result.errors, []);
  assert.equal(result.mainPages.length, 4);
  assert.equal(result.subpackages.length, 2);
  assert.equal(result.allPages.length, 10);
  assert.deepEqual(result.imageCoverage, { assets: 3, covers: 3, originals: 0 });
  assert.deepEqual(result.subpackages.map((pack) => pack.name), ["g01", "g02"]);
  assert.equal(result.sourceFileCount, f.sourceCount());
  assert.equal(result.sourceFileLimit, 500);
  assert.equal(result.enforceSourceLimit, true);
  for (const page of f.app.pages) for (const extension of [".js", ".wxml", ".json", ".wxss"]) assert.ok(f.files.has(path.join(f.root, page + extension)));
  for (const pack of result.subpackages) for (const page of pack.pages) assert.ok(!f.files.has(path.join(f.root, pack.root, page + ".wxss")));
  const bytes = (names) => names.reduce((sum, name) => sum + f.files.get(path.join(f.root, name)).length, 0);
  assert.equal(result.packageBytes, bytes(result.packagedFiles));
  assert.equal(result.totalPackageBytes, bytes(result.totalPackagedFiles));
  assert.equal(result.totalPackageBytes, result.packageBytes + result.subpackages.reduce((sum, pack) => sum + pack.bytes, 0));
});

test("groups 和 packages 支持明确 pages:3 计数，仍与实际三个声明页面一致", () => {
  const f = fixture();
  numericPages(f);
  assert.deepEqual(f.check().errors, []);
  f.mapping.packages.classic.pages = 2;
  expectError(f.check(), /packages 与 subPackages 不一致/);
});

test("内存发布规模：10 分组、28 主题封面、338 JPEG、30 三文件 wrapper、34 页和 490 文件", () => {
  const specs = Array.from({ length: 10 }, (_, index) => ({ name: "g" + String(index + 1).padStart(2, "0"), themeIds: [] }));
  const tids = Array.from({ length: 28 }, (_, index) => "theme" + String(index + 1).padStart(2, "0"));
  tids.forEach((tid, index) => specs[index % specs.length].themeIds.push(tid));
  const f = fixture(specs);
  let index = 0;
  while (Object.keys(f.mapping.assets).length < 338) {
    f.addAsset(tids[index % tids.length], 2 + Math.floor(index / tids.length));
    index++;
  }
  f.manifest();
  f.fillTo(490);
  const result = f.check({ enforceSourceLimit: true });
  assert.deepEqual(result.errors, []);
  assert.equal(result.sourceFileCount, 490);
  assert.equal(result.allPages.length, 34);
  assert.equal(result.subpackages.length, 10);
  assert.deepEqual(result.imageCoverage, { assets: 338, covers: 28, originals: 338 });
  const wrappers = result.totalPackagedFiles.filter((file) => /^groups\/g\d+\/pages\//.test(file));
  assert.equal(wrappers.length, 30 * 3);
  assert.ok(wrappers.every((file) => !file.endsWith(".wxss")));
});

test("每页 JS/WXML 必需，JSON/WXSS 可缺失，存在的可选文件被 ignore 仍报错", () => {
  for (const base of ["pages/home/index", "groups/g01/pages/chapter/index"]) {
    const optional = fixture();
    optional.remove(base + ".json");
    optional.remove(base + ".wxss");
    assert.deepEqual(optional.check().errors, []);
    for (const extension of [".js", ".wxml"]) {
      const f = fixture();
      f.remove(base + extension);
      expectError(f.check(), new RegExp("页面缺少真实文件：" + base.replace(/\//g, "\\/") + "\\" + extension));
    }
    for (const extension of [".js", ".wxml", ".json", ".wxss"]) {
      const f = fixture();
      if (extension === ".wxss") f.put(base + extension, "view {}");
      f.project.packOptions.ignore.push({ type: "file", value: base + extension });
      expectError(f.check(), /页面文件被 packOptions.ignore 排除/);
    }
  }
});

test("存在的可选 JSON 仍解析并检验组件引用，组件 JSON 声明仍必需而 WXSS 可省略", () => {
  const base = "groups/g01/pages/chapter/index";
  const f = fixture();
  f.put(base + ".json", "{");
  expectError(f.check(), /JSON 解析失败/);
  f.put(base + ".json", { usingComponents: { item: "/components/item/index" } });
  expectError(f.check(), /引用文件不存在|目标未声明 component:true/);
  f.page("components/item/index", { optional: false, js: "Component({ methods: { onTap() {} } });" });
  f.put("components/item/index.json", { component: true });
  assert.deepEqual(f.check().errors, []);
  f.put("components/item/index.wxss", '@import "/styles/missing.wxss";');
  expectError(f.check(), /引用文件不存在/);
  f.remove("components/item/index.wxss");
  f.project.packOptions.ignore.push({ type: "file", value: "components/item/index.json" });
  expectError(f.check(), /引用文件被 packOptions.ignore 排除/);
  f.project.packOptions.ignore.pop();
  f.remove("components/item/index.json");
  expectError(f.check(), /引用文件不存在|目标未声明 component:true/);
});

test("app.wxss 三种主页面样式可共享，缺失或忽略的 import 和存在的 wrapper 样式引用仍检验", () => {
  const f = fixture();
  assert.deepEqual(f.check().errors, []);
  f.remove("pages/game/index.wxss");
  expectError(f.check(), /app\.wxss：引用文件不存在/);
  f.put("pages/game/index.wxss", "view {}");
  f.project.packOptions.ignore.push({ type: "file", value: "pages/game/index.wxss" });
  expectError(f.check(), /引用文件被 packOptions.ignore 排除/);
  f.project.packOptions.ignore.pop();
  f.put("groups/g01/pages/chapter/index.wxss", '@import "/groups/g02/styles/shared.wxss";');
  f.put("groups/g02/styles/shared.wxss", "view {}");
  expectError(f.check(), /不可引用其他分包/);
  f.put("groups/g01/pages/chapter/index.wxss", 'view { background: url("../../../../../outside.png"); }');
  expectError(f.check(), /引用越出小程序根目录/);
});

test("主包单模板 include 校验真实 handler，不因 wrapper 缺样式放松 WXML 和 dispatcher", () => {
  const f = fixture();
  f.put("pages/chapter/index.wxml", '<button bindtap="missing"/>');
  expectError(f.check(), /缺少真实 JS handler：missing/);
  f.put("pages/chapter/index.wxml", "<view>{{item.title.toUpperCase()}}</view>");
  expectError(f.check(), /WXML 不支持/);
  f.put("pages/chapter/index.wxml", '<button bindtap="onTap"/>');
  f.put("groups/g01/pages/chapter/index.js", "module.exports = { onTap() {} };");
  expectError(f.check(), /页面必须恰好注册一次/);
});

test("预览 500 文件通过，501 文件失败：忽略 tests 和隐藏目录文件全部计入", () => {
  const f = fixture();
  f.fillTo(500);
  const atLimit = f.check({ enforceSourceLimit: true });
  assert.deepEqual(atLimit.errors, []);
  assert.equal(atLimit.sourceFileCount, 500);
  assert.ok(atLimit.totalPackagedFiles.length < 500);
  f.put("tests/one-more.bin", Buffer.alloc(0));
  const overLimit = f.check({ enforceSourceLimit: true });
  expectError(overLimit, /预览源码文件数超过 500：501/);
  assert.equal(overLimit.sourceFileCount, 501);
  assert.deepEqual(overLimit.totalPackagedFiles, atLimit.totalPackagedFiles);
  f.remove("tests/one-more.bin");
  f.project.packOptions.ignore.push({ type: "folder", value: ".hidden" });
  f.put(".hidden/nested/one-more.bin", Buffer.alloc(0));
  expectError(f.check({ enforceSourceLimit: true }), /预览源码文件数超过 500：501/);
  assert.deepEqual(f.check().errors, []);
});

test("默认不强制源码限制，开发根 740 文件保留；选项必须是布尔值", () => {
  const f = fixture(undefined, path.resolve(TOOLS, "../wechat-client"));
  f.manifest();
  f.fillTo(740);
  const result = plain(f.checker.checkProject());
  assert.deepEqual(result.errors, []);
  assert.equal(result.sourceFileCount, 740);
  assert.equal(result.sourceFileLimit, f.checker.SOURCE_FILE_LIMIT);
  assert.equal(result.enforceSourceLimit, false);
  assert.deepEqual(f.check({ enforceSourceLimit: false }).errors, []);
  expectError(f.check({ enforceSourceLimit: true }), /预览源码文件数超过 500：740/);
  expectError(f.check({ enforceSourceLimit: "true" }), /enforceSourceLimit 必须为布尔值/);
});

test("分组声明与 packages 联合校验 root/name/pages/成员，不使用相似名称猜测", () => {
  const cases = [
    [(f) => { f.mapping.groups = []; }, /groups 必须为对象/],
    [(f) => { delete f.mapping.groups.g01; }, /缺少或错配分组映射|唯一声明分组/],
    [(f) => { f.mapping.groups.g01.root = "groups/g02"; }, /groups 与 subPackages 不一致/],
    [(f) => { f.mapping.groups.g01.root = "groups/g01-extra"; }, /groups 与 subPackages 不一致/],
    [(f) => { f.mapping.groups.g01.pages.reverse(); }, /groups 与 subPackages 不一致/],
    [(f) => { f.mapping.groups.g01.pages = 2; }, /groups 与 subPackages 不一致/],
    [(f) => { f.mapping.groups.g01.themeIds = []; }, /themeIds 必须为非空数组/],
    [(f) => { f.mapping.groups.g01.themeIds = "classic"; }, /themeIds 必须为非空数组/],
    [(f) => { f.mapping.groups.g01.themeIds.push(null); }, /group themeId 无效/],
    [(f) => { f.mapping.groups.g01.themeIds.push("classic"); }, /主题必须属于唯一声明分组：classic/],
    [(f) => { f.mapping.groups.g02.themeIds.push("classic"); }, /主题必须属于唯一声明分组：classic/],
    [(f) => { f.mapping.groups.g01.themeIds = ["raccoon"]; }, /主题必须属于唯一声明分组：classic/],
    [(f) => { f.mapping.groups.g01.themeIds.push("ghost"); }, /缺少分包映射：ghost/],
    [(f) => { f.mapping.packages.classic.name = "g02"; }, /分组成员\/root\/name\/pages/],
    [(f) => { delete f.mapping.packages.classic.name; }, /分组成员\/root\/name\/pages/],
    [(f) => { f.mapping.packages.classic.name = "g01-extra"; }, /分组成员\/root\/name\/pages/],
    [(f) => { f.mapping.packages.classic.root = "groups/g02"; }, /分组成员\/root\/name\/pages/],
    [(f) => { f.mapping.packages.classic.root = "groups/g01-extra"; }, /分组成员\/root\/name\/pages/],
    [(f) => { f.mapping.packages.classic.pages.reverse(); }, /packages 与 subPackages 不一致/],
    [(f) => { f.mapping.packages.classic.pages = 3; }, /packages 与 subPackages 不一致/],
    [(f) => { f.mapping.packages.classic = null; }, /packages 与 subPackages 不一致/],
    [(f) => { delete f.mapping.packages.classic; }, /缺少分包映射：classic/],
    [(f) => { f.mapping.packages.ghost = { ...f.mapping.packages.classic }; }, /主题必须属于唯一声明分组：ghost/],
    [(f) => { f.mapping.groups.g03 = { root: "groups/g03", themeIds: ["ghost"], pages: [...GROUP_PAGES] }; }, /groups 与 subPackages 不一致：g03/],
    [(f) => { f.app.subPackages[0].name = "g01-extra"; }, /groups 与 subPackages 不一致/],
    [(f) => { f.app.subPackages.push({ name: "g03", root: "groups/g03", pages: [...GROUP_PAGES] }); }, /缺少或错配分组映射：g03/]
  ];
  for (const [change, pattern] of cases) {
    const f = fixture();
    change(f);
    expectError(f.check(), pattern);
  }
});

test("分组 JPEG 必须属于主题精确声明的分包，禁止跨组、相似 root 与逃出路径", () => {
  for (const target of ["groups/g02/images/classic/p01.jpg", "groups/g01-extra/images/classic/p01.jpg", "assets/classic.jpg"]) {
    const f = fixture();
    const item = f.mapping.assets[firstAsset(f)];
    f.remove(item.path);
    item.path = target;
    f.put(target, f.jpeg);
    expectError(f.check(), /asset 未映射到声明的主题分包/);
  }
  const f = fixture();
  f.mapping.assets[firstAsset(f)].path = "groups/g01/../g02/images/classic/p01.jpg";
  expectError(f.check(), /JPEG path 无效/);
  f.mapping.assets[firstAsset(f)].themeId = "classic-extra";
  expectError(f.check(), /asset 未映射到声明的主题分包/);
});

test("封面必须有主题 package 和唯一分组且属于主包，每个组成员都必须有封面", () => {
  const cases = [
    [(f) => { delete f.mapping.covers.classic; }, /缺少封面映射：classic/],
    [(f) => { f.mapping.covers.g01 = "assets/covers/g01.jpg"; f.put(f.mapping.covers.g01, f.jpeg); }, /cover 主题未声明/],
    [(f) => { f.mapping.covers.classic = f.mapping.assets[firstAsset(f)].path; }, /封面必须属于主包/],
    [(f) => { delete f.mapping.packages.classic; }, /cover 主题未声明或分组映射无效/],
    [(f) => { f.mapping.groups.g02.themeIds.push("classic"); }, /cover 主题未声明或分组映射无效/]
  ];
  for (const [change, pattern] of cases) { const f = fixture(); change(f); expectError(f.check(), pattern); }
});

test("旧无 groups 映射仍按精确主题分包名和完整 pages 匹配", () => {
  function legacy() {
    const f = fixture([{ name: "classic", themeIds: ["classic"] }, { name: "raccoon", themeIds: ["raccoon"] }]);
    delete f.mapping.groups;
    for (const pack of Object.values(f.mapping.packages)) delete pack.name;
    return f;
  }
  assert.deepEqual(legacy().check().errors, []);
  const cases = [
    [(f) => { f.mapping.packages.classic.root = "groups/raccoon"; }, /packages 与 subPackages 不一致/],
    [(f) => { f.mapping.packages.classic.pages = 3; }, /packages 与 subPackages 不一致/],
    [(f) => { f.mapping.packages.classic.pages.reverse(); }, /packages 与 subPackages 不一致/],
    [(f) => { delete f.mapping.packages.classic; }, /缺少分包映射：classic/],
    [(f) => { delete f.mapping.covers.classic; }, /缺少封面映射：classic/],
    [(f) => { f.mapping.assets[firstAsset(f)].themeId = "classic-extra"; }, /asset 未映射到声明的主题分包/]
  ];
  for (const [change, pattern] of cases) { const f = legacy(); change(f); expectError(f.check(), pattern); }
});

test("分组映射保留 bytes/hash/sourceHash、JPEG 全映射和原图元数据，不降低校验", () => {
  const cases = [
    [(f) => { f.mapping.schemaVersion = 2; }, /映射必须包含 schemaVersion:1/],
    [(f) => { f.mapping.assets = []; }, /assets、covers、packages 对象/],
    [(f) => { f.mapping.sourceHash = "bad"; }, /sourceHash 无效/],
    [(f) => { f.mapping.assets[firstAsset(f)].bytes++; }, /JPEG bytes 不一致/],
    [(f) => { f.mapping.assets[firstAsset(f)].bytes = 0; }, /bytes\/hash\/sourceHash 无效/],
    [(f) => { f.mapping.assets[firstAsset(f)].hash = "0".repeat(64); }, /JPEG hash 不一致/],
    [(f) => { f.mapping.assets[firstAsset(f)].sourceHash = "bad"; }, /bytes\/hash\/sourceHash 无效/],
    [(f) => { f.remove(f.mapping.assets[firstAsset(f)].path); }, /JPEG 不存在或未打包/],
    [(f) => { f.project.packOptions.ignore.push({ type: "file", value: f.mapping.assets[firstAsset(f)].path }); }, /JPEG 不存在或未打包/],
    [(f) => { f.mapping.assets["images/classic/p02.webp"] = { ...f.mapping.assets[firstAsset(f)] }; }, /JPEG 映射重复/],
    [(f) => { f.put("groups/g01/images/classic/extra.jpg", f.jpeg); }, /实际打包 JPEG 缺少/],
    [(f) => { f.put("assets/covers/extra.jpeg", f.jpeg); }, /实际打包 JPEG 缺少/],
    [(f) => { f.project.packOptions.ignore.push({ type: "file", value: "generated/packaged-assets.js" }); }, /映射文件未打包/],
    [(f) => { f.put("../" + firstAsset(f), Buffer.from("原图改动")); }, /sourceHash 与原始 WebP 不一致/]
  ];
  for (const [change, pattern] of cases) { const f = fixture(); change(f); expectError(f.check(), pattern); }
  const f = fixture();
  f.put("../" + firstAsset(f), f.original);
  assert.deepEqual(f.check().errors, []);
  assert.equal(f.check().imageCoverage.originals, 1);
  assert.equal(f.mapping.assets[firstAsset(f)].sourceBytes, f.original.length);
});

test("存在原始 manifest 时保留完整主题、关卡、sourceHash 和原图检查", () => {
  const cases = [
    [(f) => { f.mapping.sourceHash = "0".repeat(64); }, /sourceHash 与原始 manifest.json 不一致/],
    [(f) => { delete f.mapping.assets[firstAsset(f)]; }, /缺少或错配原始关卡/],
    [(f) => { f.mapping.assets[firstAsset(f)].themeId = "raccoon"; }, /缺少或错配原始关卡/],
    [(f) => { f.addAsset("classic", 99); f.put("../images/classic/p99.webp", f.original); }, /出现非原始关卡/],
    [(f) => { delete f.mapping.packages.classic; }, /缺少原始主题映射：classic/],
    [(f) => { delete f.mapping.covers.classic; }, /缺少原始主题映射：classic/],
    [(f) => { f.remove("../" + firstAsset(f)); }, /原始 WebP 不存在/]
  ];
  const f = fixture();
  f.manifest();
  assert.deepEqual(f.check().errors, []);
  assert.deepEqual(f.check().imageCoverage, { assets: 3, covers: 3, originals: 3 });
  for (const [change, pattern] of cases) { const invalid = fixture(); invalid.manifest(); change(invalid); expectError(invalid.check(), pattern); }
});

test("分组重叠、独立分包、跨组 JS/WXML/组件及未声明导航继续拒绝", () => {
  const cases = [
    [(f) => { f.app.subPackages[0].independent = true; }, /independent:true/],
    [(f) => { f.app.subPackages[1].root = "groups/g01/nested"; }, /root 不可重叠/],
    [(f) => { f.put("groups/g01/pages/chapter/index.js", "require('/groups/g02/util'); Page({onTap(){}});"); f.put("groups/g02/util.js", "module.exports = {};"); }, /不可引用其他分包/],
    [(f) => { f.put("groups/g01/pages/chapter/index.wxml", '<include src="/groups/g02/pages/chapter/index.wxml"/>'); }, /不可引用其他分包/],
    [(f) => { f.put("pages/home/index.wxml", '<include src="/groups/g01/pages/chapter/index.wxml"/>'); }, /主包不可引用分包/],
    [(f) => { f.put("groups/g01/pages/chapter/index.json", { usingComponents: { item: "/groups/g02/components/item/index" } }); }, /不可引用其他分包/],
    [(f) => { f.put("groups/g01/pages/chapter/index.wxml", '<navigator url="/groups/g03/pages/chapter/index"/>'); }, /页面导航未声明/],
    [(f) => { f.project.packOptions.ignore = []; }, /必须明确排除 tests/]
  ];
  for (const [change, pattern] of cases) { const f = fixture(); change(f); expectError(f.check(), pattern); }
});

test("主包与每组各 2 MiB、总包 20 MiB 继续按打包事实独立计算", () => {
  const main = fixture();
  main.put("assets/large.bin", Buffer.alloc(main.checker.MAIN_PACKAGE_LIMIT));
  expectError(main.check(), /主包静态包体超过 2 MiB/);
  const sub = fixture();
  sub.put("groups/g01/large.bin", Buffer.alloc(sub.checker.MAIN_PACKAGE_LIMIT));
  expectError(sub.check(), /分包 groups\/g01 静态包体超过 2 MiB/);
  const total = fixture(Array.from({ length: 11 }, (_, index) => ({ name: "g" + index, themeIds: ["tid" + index] })));
  for (const pack of total.app.subPackages) total.put(pack.root + "/large.bin", Buffer.alloc(total.checker.MAIN_PACKAGE_LIMIT - 8192));
  const result = total.check();
  expectError(result, /总静态包体超过 20 MiB/);
  assert.ok(result.subpackages.every((pack) => pack.bytes < total.checker.MAIN_PACKAGE_LIMIT));
  assert.ok(result.packageBytes < total.checker.MAIN_PACKAGE_LIMIT);
  assert.equal(total.checker.MAIN_PACKAGE_LIMIT, 2 * 1024 * 1024);
  assert.equal(total.checker.TOTAL_PACKAGE_LIMIT, 20 * 1024 * 1024);
});

test("CLI helper 支持绝对 directory 与 preview，默认有 release 时强制限制否则只检查开发根", () => {
  const f = fixture();
  const resolve = (args) => plain(f.checker.resolveCliOptions(args));
  assert.deepEqual(resolve(["--directory", f.root, "--preview"]), { root: f.root, options: { enforceSourceLimit: true } });
  assert.deepEqual(resolve(["--preview", "--directory", f.root]), { root: f.root, options: { enforceSourceLimit: true } });
  assert.deepEqual(resolve(["--directory", f.root]), { root: f.root, options: { enforceSourceLimit: false } });
  const sourceRoot = path.resolve(TOOLS, "../wechat-client");
  const releaseRoot = path.resolve(TOOLS, "../wechat-release");
  assert.deepEqual(resolve([]), { root: sourceRoot, options: { enforceSourceLimit: false } });
  assert.deepEqual(resolve(["--preview"]), { root: sourceRoot, options: { enforceSourceLimit: true } });
  f.put(releaseRoot + "/exists.bin", Buffer.alloc(0));
  assert.deepEqual(resolve([]), { root: releaseRoot, options: { enforceSourceLimit: true } });
  assert.deepEqual(resolve(["--directory", f.root]), { root: f.root, options: { enforceSourceLimit: false } });
  for (const args of [["--directory"], ["--directory", "relative"], ["--preview", "--preview"], ["--directory", f.root, "--directory", f.root], ["--unknown"]]) assert.throws(() => resolve(args), /必须指定绝对路径|未知或重复命令行参数/);
});

test("内存 CLI 输出真实文件数和未强制提醒，preview 超限设置失败退出码", () => {
  const f = fixture();
  f.fillTo(500);
  const passed = f.runCli(["--directory", f.root, "--preview"]);
  assert.equal(passed.exitCode, 0);
  assert.deepEqual(passed.stderr, []);
  assert.ok(passed.logs.some((line) => /预览源码文件数：500 \/ 500/.test(line)));
  f.put("tests/extra.bin", Buffer.alloc(0));
  const failed = f.runCli(["--directory", f.root, "--preview"]);
  assert.equal(failed.exitCode, 1);
  assert.ok(failed.stderr.some((line) => /预览源码文件数超过 500：501/.test(line)));
  const development = f.runCli(["--directory", f.root]);
  assert.equal(development.exitCode, 0);
  assert.ok(development.logs.some((line) => /提醒：未强制预览源码 500 文件上限/.test(line)));
  const invalid = f.runCli(["--directory", "relative"]);
  assert.equal(invalid.exitCode, 1);
  assert.ok(invalid.stderr.some((line) => /必须指定绝对路径/.test(line)));
});

test("无参数 CLI 自动选 release 并限制 501，否则开发根 740 仅提醒", () => {
  const release = fixture(undefined, path.resolve(TOOLS, "../wechat-release"));
  release.fillTo(501);
  const preview = release.runCli([]);
  assert.equal(preview.exitCode, 1);
  assert.ok(preview.logs.some((line) => line === "检查目录：" + release.root));
  assert.ok(preview.stderr.some((line) => /预览源码文件数超过 500：501/.test(line)));
  const source = fixture(undefined, path.resolve(TOOLS, "../wechat-client"));
  source.manifest();
  source.fillTo(740);
  const development = source.runCli([]);
  assert.equal(development.exitCode, 0);
  assert.deepEqual(development.stderr, []);
  assert.ok(development.logs.some((line) => line === "检查目录：" + source.root));
  assert.ok(development.logs.some((line) => /未强制预览源码 500 文件上限；当前 740 个文件/.test(line)));
});
