"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHash } = require("node:crypto");
const Checker = require("../../tools/check-miniprogram");
const CLIENT = path.resolve(__dirname, "..");
const TOOLS = path.resolve(__dirname, "../../tools");
const CHECKER_SOURCE = fs.readFileSync(path.join(TOOLS, "check-miniprogram.js"), "utf8");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const plain = (value) => JSON.parse(JSON.stringify(value));

// 全部 fixtures 存在内存；不写工作树、临时目录或个人目录。
function fixture() {
  const root = "/fixture/project/wechat-client";
  const files = new Map();
  function put(relative, value) {
    const file = path.resolve(root, relative);
    files.set(file, Buffer.isBuffer(value) ? value : Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));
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
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, __dirname: TOOLS, require: (name) => name === "node:fs" ? fixtureFs : require(name) });
  new vm.Script(CHECKER_SOURCE, { filename: "check-miniprogram.js" }).runInContext(context);
  const app = { pages: ["pages/home/index"], lazyCodeLoading: "requiredComponents", subPackages: [{ root: "stories/a", name: "a", pages: ["pages/chapter/index"] }] };
  const project = { compileType: "miniprogram", miniprogramRoot: "./", packOptions: { ignore: [{ type: "folder", value: "tests" }] } };
  function page(base, js = "Page({ onTap() {} });", wxml = '<button bindtap="onTap">打开</button>') {
    put(base + ".js", js);
    put(base + ".wxml", wxml);
    put(base + ".wxss", "view { color: #333; }");
    put(base + ".json", {});
  }
  function addPackage(name) {
    const pack = { name, root: "stories/" + name, pages: ["pages/chapter/index"] };
    app.subPackages.push(pack);
    page(pack.root + "/pages/chapter/index");
    return pack;
  }
  function check() {
    put("app.json", app);
    put("project.config.json", project);
    return plain(module.exports.checkProject(root));
  }
  page("pages/home/index");
  page("stories/a/pages/chapter/index");
  put("config.js", "module.exports = { resourceMode: 'packaged' };");
  put("tests/ignored.js", "const ignored = true;");
  return { root, files, put, remove, app, project, page, addPackage, check };
}

function expectError(result, pattern) {
  assert.ok(result.errors.some((error) => pattern.test(error)), JSON.stringify(result.errors));
}

function mappedFixture() {
  const f = fixture();
  const original = Buffer.from("原始 WebP 的测试字节：只测摘要，不冒充解码器");
  const jpeg = Buffer.from("投影 JPEG 的测试字节：只测字节与摘要");
  const asset = "images/a/p01.webp";
  const imagePath = "stories/a/images/p01.jpg";
  const cover = "assets/covers/a.jpg";
  const mapping = {
    schemaVersion: 1,
    sourceHash: sha256(Buffer.from("无原始 manifest 的独立 fixture")),
    assets: { [asset]: { path: imagePath, themeId: "a", bytes: jpeg.length, hash: sha256(jpeg), sourceHash: sha256(original) } },
    covers: { a: cover },
    packages: { a: { root: "stories/a", pages: ["pages/chapter/index"] } }
  };
  f.put(imagePath, jpeg);
  f.put(cover, jpeg);
  function writeMapping() { f.put("generated/packaged-assets.js", "module.exports = " + JSON.stringify(mapping) + ";"); }
  writeMapping();
  return { ...f, original, jpeg, asset, imagePath, cover, mapping, writeMapping };
}

test("分包 checker 返回主包兼容字段、所有页面和互不重复的真实静态字节", () => {
  const f = fixture();
  f.put("assets/main.bin", Buffer.alloc(37));
  f.put("stories/a/images/resource.bin", Buffer.alloc(53));
  f.put("ignored/cache.bin", Buffer.alloc(101));
  f.project.packOptions.ignore.push({ type: "folder", value: "ignored" });
  const result = f.check();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.pages, f.app.pages);
  assert.deepEqual(result.mainPages, f.app.pages);
  assert.deepEqual(result.allPages, ["pages/home/index", "stories/a/pages/chapter/index"]);
  const bytes = (names) => names.reduce((sum, name) => sum + f.files.get(path.join(f.root, name)).length, 0);
  assert.equal(result.packageBytes, bytes(result.packagedFiles));
  assert.equal(result.totalPackageBytes, bytes(result.totalPackagedFiles));
  assert.equal(result.subpackages[0].bytes, bytes(result.totalPackagedFiles.filter((name) => name.startsWith("stories/a/"))));
  assert.equal(result.totalPackageBytes, result.packageBytes + result.subpackages[0].bytes);
  assert.deepEqual(result.subpackages[0].pages, ["pages/chapter/index"]);
  assert.ok(result.packagedFiles.every((name) => !name.startsWith("stories/") && !name.startsWith("tests/") && !name.startsWith("ignored/")));
});

test("工厂 dispatcher 遍历相对 require、递归展开 include，读取真实函数而不调用 handler", () => {
  const f = fixture();
  f.put("utils/handlers.js", "module.exports = { onTap() { throw new Error('handler 不应执行'); } };");
  f.put("utils/factory.js", "const Handlers = require('./handlers'); const Config = require('../config'); module.exports = function(tid) { return { onTap: Handlers.onTap, onArrow: () => {}, onExpression: function() {}, onLoad() { throw new Error('生命周期不应执行'); }, data: { tid, mode: Config.resourceMode } }; };");
  f.page("pages/home/index", "const create = require('../../utils/factory'); Page(create());", '<include src="../../templates/shared.wxml" />');
  f.page("stories/a/pages/chapter/index", "const create = require('../../../../utils/factory'); Page(create('a'));", '<include src="../../../../templates/shared.wxml" />');
  f.put("templates/shared.wxml", '<view><include src="./inner.wxml" /></view>');
  f.put("templates/inner.wxml", '<button bindtap="onTap"/><button catchtap="onArrow"/><button bind:tap="onExpression"/>');
  assert.deepEqual(f.check().errors, []);
  f.put("templates/inner.wxml", '<button bindtap="absent"/>');
  expectError(f.check(), /真实 JS handler：absent/);
  f.put("templates/inner.wxml", '<view>{{item.title.toUpperCase()}}</view>');
  expectError(f.check(), /WXML 不支持/);
});

test("直接函数字段、函数简写与 Component methods 的 handler 都由 dispatcher 识别", () => {
  const f = fixture();
  f.put("stories/a/pages/chapter/index.js", "const direct = function() {}; Page({ onTap: direct, onArrow: event => {}, onExpression: function(event) {}, onShort(event) {} });");
  f.put("stories/a/pages/chapter/index.wxml", '<button bindtap="onTap"/><button bindtap="onArrow"/><button bindtap="onExpression"/><button bindtap="onShort"/>');
  assert.deepEqual(f.check().errors, []);
  f.page("components/direct/index", "Component({methods:{onTap: function(){}}});");
  f.put("components/direct/index.json", { component: true });
  assert.deepEqual(f.check().errors, []);
});

test("dispatcher 不把依赖中的未注册函数、data 属性或非函数字段当成 handler", () => {
  for (const handler of ["unregistered", "dataFunction", "stringHandler"]) {
    const f = fixture();
    f.put("utils/functions.js", "module.exports = { unregistered() {} };");
    f.put("stories/a/pages/chapter/index.js", "require('../../../../utils/functions'); Page({ data: { dataFunction() {} }, stringHandler: 'onTap', onTap() {} });");
    f.put("stories/a/pages/chapter/index.wxml", '<button bindtap="' + handler + '"/>');
    expectError(f.check(), /缺少真实 JS handler/);
  }
});

test("页面必须真实注册，其他模块的 Page 注册不能冒充本页 handler", () => {
  const f = fixture();
  f.put("utils/other-page.js", "Page({foreign(){}}); module.exports = {};");
  f.put("stories/a/pages/chapter/index.js", "require('../../../../utils/other-page'); Page({onTap(){}});");
  f.put("stories/a/pages/chapter/index.wxml", '<button bindtap="foreign"/>');
  expectError(f.check(), /缺少真实 JS handler：foreign/);
  f.put("stories/a/pages/chapter/index.js", "module.exports = {onTap(){}};");
  expectError(f.check(), /页面必须恰好注册一次/);
});

test("递归 require 的 index.js 与 JSON 均可解析，循环依赖不递归溢出", () => {
  const f = fixture();
  f.put("utils/factory/index.js", "const state = require('../state.json'); require('../cycle'); module.exports = () => ({ onTap() {}, data: state });");
  f.put("utils/state.json", { title: "测试" });
  f.put("utils/cycle.js", "require('./factory'); module.exports = {};");
  f.put("stories/a/pages/chapter/index.js", "Page(require('../../../../utils/factory')());");
  assert.deepEqual(f.check().errors, []);
});

test("递归 include 循环、模板文件缺失和 WXML 标签错误均报告", () => {
  const f = fixture();
  f.put("stories/a/pages/chapter/index.wxml", '<include src="../../../../templates/first.wxml" />');
  f.put("templates/first.wxml", '<include src="./second.wxml"/>');
  f.put("templates/second.wxml", '<include src="./first.wxml"/>');
  expectError(f.check(), /循环引用/);
  f.remove("templates/second.wxml");
  expectError(f.check(), /引用文件不存在/);
  f.put("templates/second.wxml", "<view><button></view>");
  expectError(f.check(), /标签未正确配对|未关闭标签/);
});

test("分包可引用主包 JS、WXML、WXSS、图片和组件，不复制模板实现", () => {
  const f = fixture();
  f.put("utils/handler.js", "module.exports = function() { return { onTap() {} }; };");
  f.put("templates/shared.wxml", '<view><image src="/assets/a.jpg"/><button bindtap="onTap"/></view>');
  f.put("assets/a.jpg", Buffer.from("仅静态资源字节"));
  f.put("styles/shared.wxss", "view { color: #333; }");
  f.page("components/item/index", "Component({ methods: { onTap() {} } });");
  f.put("components/item/index.json", { component: true });
  f.put("stories/a/pages/chapter/index.js", "Page(require('../../../../utils/handler')());");
  f.put("stories/a/pages/chapter/index.wxml", '<include src="../../../../templates/shared.wxml"/>');
  f.put("stories/a/pages/chapter/index.wxss", '@import "../../../../styles/shared.wxss";');
  f.put("stories/a/pages/chapter/index.json", { usingComponents: { item: "/components/item/index" } });
  assert.deepEqual(f.check().errors, []);
});

test("负例：主包到分包、分包到其他分包的 JS/WXML/WXSS/资源/组件引用被拒绝", () => {
  const cases = [
    ["js", "const value = require('/stories/b/utils/value'); Page({ onTap() {} });"],
    ["wxml", '<include src="/stories/b/templates/shared.wxml"/>'],
    ["wxml", '<import src="/stories/b/templates/shared.wxml"/>'],
    ["wxml", '<image src="/stories/b/images/b.jpg"/>'],
    ["js", "const image = '/stories/b/images/b.jpg'; Page({ onTap() {} });"],
    ["wxss", '@import "/stories/b/styles/shared.wxss";'],
    ["wxss", 'view { background: url("/stories/b/images/b.jpg"); }'],
    ["json", { usingComponents: { item: "/stories/b/components/item/index" } }]
  ];
  for (const base of ["pages/home/index", "stories/a/pages/chapter/index"]) {
    for (const [extension, text] of cases) {
      const f = fixture();
      f.addPackage("b");
      f.put("stories/b/utils/value.js", "module.exports = 1;");
      f.put("stories/b/templates/shared.wxml", "<view/>");
      f.put("stories/b/images/b.jpg", Buffer.from("资源"));
      f.put("stories/b/styles/shared.wxss", "view{}");
      f.page("stories/b/components/item/index", "Component({methods:{onTap(){}}});");
      f.put("stories/b/components/item/index.json", { component: true });
      f.put(base + "." + extension, text);
      expectError(f.check(), base.startsWith("pages/") ? /主包不可引用分包/ : /不可引用其他分包/);
    }
  }
});

test("明确静态页面导航检查声明且允许跨包，普通 flags 和动态 mapping 不被误报", () => {
  const f = fixture();
  f.addPackage("b");
  f.put("utils/flags.js", "module.exports = { kinds: ['chapter', 'game', 'reader'], route(kind, tid) { return '/' + 'stories/' + tid + '/pages/' + kind + '/index'; } };");
  f.put("pages/home/index.js", "const flags = require('../../utils/flags'); Page({ onTap() { wx.navigateTo({url:'/stories/b/pages/chapter/index?tid=b'}); wx.redirectTo({url:flags.route('chapter','a')}); } });");
  f.put("stories/a/pages/chapter/index.wxml", '<navigator url="/stories/b/pages/chapter/index?tid=b">打开</navigator>');
  assert.deepEqual(f.check().errors, []);
  f.put("pages/home/index.js", "Page({onTap(){wx.navigateTo({url:'/stories/missing/pages/chapter/index'});}});");
  expectError(f.check(), /JS|页面导航未声明/);
  f.put("stories/a/pages/chapter/index.wxml", '<navigator url="/stories/missing/pages/chapter/index"/>');
  expectError(f.check(), /页面导航未声明/);
});

test("负例：缺分包声明、非法 root、重复重叠 root/name、独立分包以及缺少必要页面文件", () => {
  const changes = [
    [(f) => { delete f.app.subPackages; }, /未在 pages\/subPackages 声明/],
    [(f) => { f.app.subPackages[0].root = "../stories/a"; }, /无效 subPackages root/],
    [(f) => { f.app.subPackages[0].root = "stories/../a"; }, /无效 subPackages root/],
    [(f) => { f.app.subPackages[0].root = "/stories/a"; }, /无效 subPackages root/],
    [(f) => { f.app.subPackages[0].root = "stories/a/"; }, /无效 subPackages root/],
    [(f) => { f.app.subPackages.push({ root: "stories/a/nested", name: "nested", pages: ["pages/index"] }); }, /root 不可重叠/],
    [(f) => { f.app.subPackages.push({ root: "stories", name: "parent", pages: ["pages/index"] }); }, /root 不可重叠/],
    [(f) => { f.app.subPackages.push({ ...f.app.subPackages[0] }); }, /重复 subPackages name|root 不可重叠/],
    [(f) => { f.addPackage("b").name = "a"; }, /重复 subPackages name/],
    [(f) => { f.app.subPackages[0].independent = true; }, /independent:true/],
    [(f) => { f.app.subPackages[0].pages = ["../pages/index"]; }, /无效 pages 路径/],
    [(f) => { f.app.pages.push("stories/a/pages/chapter/index"); }, /主包 pages 不可位于分包 root/],
    [(f) => { f.app.subPackages = {}; }, /subPackages 必须为数组/],
    [(f) => { f.app.subPackages[0].pages = []; }, /分包 pages 声明为空/]
  ];
  for (const [change, pattern] of changes) {
    const f = fixture();
    change(f);
    expectError(f.check(), pattern);
  }
  for (const extension of [".js", ".wxml"]) {
    const f = fixture();
    f.remove("stories/a/pages/chapter/index" + extension);
    expectError(f.check(), /页面缺少真实文件/);
  }
  for (const extension of [".json", ".wxss"]) {
    const f = fixture();
    f.remove("stories/a/pages/chapter/index" + extension);
    assert.deepEqual(f.check().errors, [], "微信页面的 JSON/WXSS 为可选文件");
  }
});

test("负例：主包和单个分包各自 2 MiB，总包保守 20 MiB，不把总包误作主包", () => {
  const main = fixture();
  main.put("assets/large.bin", Buffer.alloc(Checker.MAIN_PACKAGE_LIMIT));
  expectError(main.check(), /主包静态包体超过 2 MiB/);
  const sub = fixture();
  sub.put("stories/a/large.bin", Buffer.alloc(Checker.MAIN_PACKAGE_LIMIT));
  const subResult = sub.check();
  expectError(subResult, /分包 stories\/a 静态包体超过 2 MiB/);
  assert.ok(subResult.packageBytes < Checker.MAIN_PACKAGE_LIMIT);
  const total = fixture();
  for (let index = 0; index < 11; index++) {
    const name = "p" + index;
    total.addPackage(name);
    total.put("stories/" + name + "/large.bin", Buffer.alloc(Checker.MAIN_PACKAGE_LIMIT - 4096));
  }
  const result = total.check();
  expectError(result, /总静态包体超过 20 MiB/);
  assert.ok(result.packageBytes < Checker.MAIN_PACKAGE_LIMIT);
  assert.ok(result.subpackages.every((pack) => pack.bytes <= Checker.MAIN_PACKAGE_LIMIT));
});

test("ignore 静态规则影响各包字节，必需页面与引用被排除仍报告", () => {
  const f = fixture();
  f.put("assets/ignored.bin", Buffer.alloc(Checker.MAIN_PACKAGE_LIMIT));
  f.put("stories/a/ignored.bin", Buffer.alloc(Checker.MAIN_PACKAGE_LIMIT));
  f.project.packOptions.ignore.push({ type: "suffix", value: ".bin" });
  assert.deepEqual(f.check().errors, []);
  f.project.packOptions.ignore.push({ type: "file", value: "stories/a/pages/chapter/index.wxml" });
  expectError(f.check(), /页面文件被 packOptions.ignore 排除/);
  f.project.packOptions.ignore.push({ type: "file", value: "config.js" });
  f.put("pages/home/index.js", "require('../../config'); Page({onTap(){}});");
  expectError(f.check(), /引用文件被 packOptions.ignore 排除/);
  f.project.packOptions.ignore = [];
  expectError(f.check(), /必须明确排除 tests/);
  f.project.packOptions.ignore = [null];
  expectError(f.check(), /不支持此 ignore 规则/);
});

test("引用不可越出根目录，缺少 require/资源也明确报告", () => {
  const f = fixture();
  f.put("stories/a/pages/chapter/index.js", "require('../../../../../outside'); Page({onTap(){}});");
  expectError(f.check(), /引用越出小程序根目录/);
  f.put("stories/a/pages/chapter/index.js", "require('../../../../utils/missing'); Page({onTap(){}});");
  expectError(f.check(), /引用文件不存在/);
  f.put("stories/a/pages/chapter/index.wxml", '<image src="/assets/missing.jpg"/>');
  expectError(f.check(), /引用文件不存在/);
});

test("映射 fixtures 不硬依赖真实根目录，所有 assets/covers/packages 对象对应实际文件", () => {
  const f = mappedFixture();
  const result = f.check();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.imageCoverage, { assets: 1, covers: 1, originals: 0 });
  f.put("../images/a/p01.webp", f.original);
  assert.deepEqual(f.check().imageCoverage, { assets: 1, covers: 1, originals: 1 });
  f.put("../images/a/p01.webp", Buffer.from("原图已改变"));
  expectError(f.check(), /sourceHash 与原始 WebP 不一致/);
});

test("负例：JPEG 字节/hash、原图 sourceHash、丢失/额外/重复映射及未声明分包", () => {
  const changes = [
    [(f) => { f.mapping.assets[f.asset].bytes++; }, /JPEG bytes 不一致/],
    [(f) => { f.mapping.assets[f.asset].hash = "0".repeat(64); }, /JPEG hash 不一致/],
    [(f) => { f.mapping.assets[f.asset].sourceHash = "无效"; }, /bytes\/hash\/sourceHash 无效/],
    [(f) => { f.remove(f.imagePath); }, /JPEG 不存在或未打包/],
    [(f) => { f.put("stories/a/images/extra.jpg", f.jpeg); }, /实际打包 JPEG 缺少/],
    [(f) => { f.mapping.assets["images/a/p02.webp"] = { ...f.mapping.assets[f.asset] }; }, /JPEG 映射重复/],
    [(f) => { f.mapping.assets[f.asset].themeId = "missing"; }, /未映射到声明的主题分包/],
    [(f) => { f.mapping.assets[f.asset].path = "../outside.jpg"; }, /JPEG path 无效/],
    [(f) => { f.put("assets/extra.jpg", f.jpeg); }, /实际打包 JPEG 缺少/],
    [(f) => { delete f.mapping.covers.a; }, /缺少封面映射/],
    [(f) => { f.mapping.covers.a = "assets/covers/missing.jpg"; }, /JPEG 不存在或未打包/],
    [(f) => { f.mapping.covers.a = f.imagePath; }, /封面必须属于主包/],
    [(f) => { f.mapping.packages.a.root = "stories/wrong"; }, /packages 与 subPackages 不一致/],
    [(f) => { f.mapping.packages.a.pages = ["pages/missing/index"]; }, /packages 与 subPackages 不一致/],
    [(f) => { delete f.mapping.packages.a; }, /缺少分包映射/],
    [(f) => { f.mapping.packages.ghost = { root: "stories/ghost", pages: [] }; }, /packages 与 subPackages 不一致/],
    [(f) => { f.mapping.assets = []; }, /assets、covers、packages 对象/],
    [(f) => { f.mapping.covers = []; }, /assets、covers、packages 对象/]
  ];
  for (const [change, pattern] of changes) {
    const f = mappedFixture();
    change(f);
    f.writeMapping();
    expectError(f.check(), pattern);
  }
});

test("存在 fixture 原始 manifest 时校验总 sourceHash、关卡与主题完整性", () => {
  const f = mappedFixture();
  const manifest = { themes: [{ id: "a", cover: "images/a/cover.webp", pages: [{ img: f.asset }] }] };
  const bytes = Buffer.from(JSON.stringify(manifest));
  f.put("../manifest.json", bytes);
  f.put("../" + f.asset, f.original);
  f.mapping.sourceHash = sha256(bytes);
  f.writeMapping();
  assert.deepEqual(f.check().errors, []);
  f.mapping.sourceHash = "0".repeat(64);
  f.writeMapping();
  expectError(f.check(), /sourceHash 与原始 manifest.json 不一致/);
  f.mapping.sourceHash = sha256(bytes);
  delete f.mapping.assets[f.asset];
  f.writeMapping();
  expectError(f.check(), /缺少或错配原始关卡/);
});

test("真实生成物：28 个普通分包、338 个关卡 JPEG、84 个 wrapper 加 4 个主包页面", () => {
  const result = Checker.checkProject(CLIENT);
  assert.deepEqual(result.errors, []);
  assert.equal(result.mainPages.length, 4);
  assert.equal(result.subpackages.length, 28);
  assert.equal(result.allPages.length, 88);
  assert.equal(result.imageCoverage.assets, 338);
  assert.equal(result.imageCoverage.originals, 338);
  assert.equal(result.imageCoverage.covers, 28);
  assert.ok(result.packageBytes > 0 && result.packageBytes <= Checker.MAIN_PACKAGE_LIMIT);
  assert.ok(result.totalPackageBytes <= Checker.TOTAL_PACKAGE_LIMIT);
  const app = JSON.parse(fs.readFileSync(path.join(CLIENT, "app.json"), "utf8"));
  const manifestBytes = fs.readFileSync(path.join(CLIENT, "../manifest.json"));
  const manifest = JSON.parse(manifestBytes);
  const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  const mapping = new vm.Script("const module = { exports: {} };\n" + fs.readFileSync(path.join(CLIENT, "generated/packaged-assets.js"), "utf8") + "\nmodule.exports;").runInContext(context, { timeout: 1000 });
  assert.equal(mapping.sourceHash, sha256(manifestBytes));
  assert.deepEqual(Object.keys(mapping.packages).sort(), manifest.themes.map((theme) => theme.id).sort());
  assert.deepEqual(Object.keys(mapping.assets).sort(), manifest.themes.flatMap((theme) => theme.pages.map((page) => page.img)).sort());
  assert.deepEqual(Object.keys(mapping.covers).sort(), Object.keys(mapping.packages).sort());
  const mappedPaths = new Set([...Object.values(mapping.assets).map((item) => item.path), ...Object.values(mapping.covers)]);
  const actualJpegs = result.totalPackagedFiles.filter((file) => /\.jpg$/i.test(file) && (file.startsWith("stories/") || file.startsWith("assets/covers/")));
  assert.deepEqual([...mappedPaths].sort(), actualJpegs.sort());
  for (const [asset, item] of Object.entries(mapping.assets)) {
    const bytes = fs.readFileSync(path.join(CLIENT, item.path));
    assert.equal(bytes.length, item.bytes, item.path);
    assert.equal(sha256(bytes), item.hash, item.path);
    assert.equal(sha256(fs.readFileSync(path.join(CLIENT, "..", asset))), item.sourceHash, asset);
  }
  for (const pack of result.subpackages) {
    assert.ok(pack.bytes <= Checker.MAIN_PACKAGE_LIMIT, pack.root);
    assert.equal(pack.root, "stories/" + pack.name);
    assert.deepEqual(pack.pages, ["pages/chapter/index", "pages/game/index", "pages/reader/index"]);
    assert.ok(app.subPackages.find((entry) => entry.root === pack.root).independent !== true);
    for (const page of pack.pages) {
      const kind = page.split("/")[1];
      const base = path.join(CLIENT, pack.root, page);
      const js = fs.readFileSync(base + ".js", "utf8");
      assert.match(js, new RegExp("require\\(['\"]\\.\\./\\.\\./\\.\\./\\.\\./utils/" + kind + "-page['\"]\\)"));
      assert.match(js, new RegExp("Page\\(\\w+\\(['\"]" + pack.name + "['\"]\\)\\)"));
      assert.match(fs.readFileSync(base + ".wxml", "utf8"), new RegExp("<include\\s+src=['\"]\\.\\./\\.\\./\\.\\./\\.\\./pages/" + kind + "/index\\.wxml['\"]\\s*/>"));
      assert.match(fs.readFileSync(base + ".wxss", "utf8"), new RegExp("@import\\s+['\"]\\.\\./\\.\\./\\.\\./\\.\\./pages/" + kind + "/index\\.wxss['\"]"));
      assert.deepEqual(JSON.parse(fs.readFileSync(base + ".json", "utf8")), JSON.parse(fs.readFileSync(path.join(CLIENT, "pages", kind, "index.json"), "utf8")));
    }
  }
  assert.equal(result.packageBytes, result.packagedFiles.reduce((sum, file) => sum + fs.statSync(path.join(CLIENT, file)).size, 0));
  assert.equal(result.totalPackageBytes, result.packageBytes + result.subpackages.reduce((sum, pack) => sum + pack.bytes, 0));
});
