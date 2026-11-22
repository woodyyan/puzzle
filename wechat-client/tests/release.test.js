"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const nativeFs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHash } = require("node:crypto");
const ROOT = path.resolve(__dirname, "../..");
const SOURCE = path.join(ROOT, "wechat-client");
const RELEASE = path.join(ROOT, "wechat-release");
const KINDS = ["chapter", "game", "reader"];
const GROUP_PAGES = KINDS.map((kind) => "pages/" + kind + "/index");
const MAIN_PAGES = ["pages/home/index", ...GROUP_PAGES];
const PROGRESS_KEY = "puzzle_wechat_progress_v1";
const FX_KEY = "puzzle_wechat_fx_on";
const clone = (value) => value === undefined ? undefined : structuredClone(value);
const plain = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// 测试和 checker 只获得读取接口，不生成 fixture、不写发布目录或源目录。
const fs = new Proxy(Object.freeze(Object.fromEntries(
  ["readFileSync", "readdirSync", "statSync", "lstatSync", "existsSync", "realpathSync"]
    .map((key) => [key, nativeFs[key].bind(nativeFs)])
)), {
  get(target, key) {
    if (key in target) return target[key];
    throw new Error("发布测试禁止文件系统写入或未知接口：" + String(key));
  }
});
const read = (relative) => fs.readFileSync(path.join(RELEASE, relative), "utf8");
assert.ok(fs.existsSync(path.join(RELEASE, "generated/packaged-assets.js")), "请等待主 agent 生成真实 wechat-release，不使用源目录替代");
const mappingModule = { exports: {} };
new vm.Script(read("generated/packaged-assets.js")).runInNewContext({ module: mappingModule });
assert.ok(mappingModule.exports.groups && Object.keys(mappingModule.exports.groups).length === 10,
  "发布根还未生成完整 groups，请等待主 agent；不能跳过或猜测通过");
const MANIFEST_BYTES = fs.readFileSync(path.join(ROOT, "manifest.json"));
const MANIFEST = JSON.parse(MANIFEST_BYTES);
const sourceModule = { exports: {} };
new vm.Script(fs.readFileSync(path.join(SOURCE, "generated/packaged-assets.js"), "utf8"))
  .runInNewContext({ module: sourceModule });
const ORIGINAL_MAP = plain(sourceModule.exports);
const Core = require(path.join(RELEASE, "generated/puzzle-core.js"));

function filesIn(root, relative = "") {
  return fs.readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap((entry) => {
    const file = relative ? relative + "/" + entry.name : entry.name;
    assert.equal(entry.isSymbolicLink(), false, "发布与源资源不可使用符号链接：" + file);
    if (entry.isDirectory()) return filesIn(root, file);
    assert.ok(entry.isFile(), "只能包含普通文件：" + file);
    return [file];
  }).sort();
}

function jpegSize(bytes) {
  assert.equal(bytes.readUInt16BE(0), 0xffd8, "真实文件必须为 JPEG");
  assert.equal(bytes.readUInt16BE(bytes.length - 2), 0xffd9, "JPEG 必须完整结束");
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    assert.equal(bytes[offset++], 0xff);
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    assert.ok(marker !== 0xda && marker !== 0xd9, "扫描数据前必须找到 JPEG 尺寸");
    const length = bytes.readUInt16BE(offset);
    assert.ok(length >= 2 && offset + length <= bytes.length);
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    }
    offset += length;
  }
  assert.fail("JPEG 缺少尺寸头");
}

function webpSize(bytes) {
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const type = bytes.toString("ascii", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
    assert.ok(data + length <= bytes.length);
    if (type === "VP8X") return { width: bytes.readUIntLE(data + 4, 3) + 1, height: bytes.readUIntLE(data + 7, 3) + 1 };
    if (type === "VP8 ") {
      assert.equal(bytes.toString("hex", data + 3, data + 6), "9d012a");
      return { width: bytes.readUInt16LE(data + 6) & 0x3fff, height: bytes.readUInt16LE(data + 8) & 0x3fff };
    }
    if (type === "VP8L") {
      assert.equal(bytes[data], 0x2f);
      const bits = bytes.readUInt32LE(data + 1);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    offset = data + length + (length & 1);
  }
  assert.fail("WebP 缺少尺寸头");
}

function createWx(storage = new Map()) {
  const forbidden = [];
  const navigation = [];
  const storageCalls = [];
  function storageAccess(method, key) {
    storageCalls.push({ method, key });
    assert.ok([PROGRESS_KEY, FX_KEY].includes(key), "仅允许现有进度模块的微信独立进度/特效偏好键：" + key);
  }
  const wx = {
    env: { USER_DATA_PATH: "/memory/release-userfiles" },
    getStorageSync(key) { storageAccess("get", key); return clone(storage.get(key)); },
    setStorageSync(key, value) { storageAccess("set", key); storage.set(key, clone(value)); },
    removeStorageSync(key) { storageAccess("remove", key); storage.delete(key); },
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 })
  };
  for (const method of ["request", "downloadFile", "uploadFile", "connectSocket", "sendSocketMessage", "getFileSystemManager", "loadSubpackage"]) {
    wx[method] = () => { forbidden.push(method); throw new Error("release 禁止调用 wx." + method); };
  }
  for (const method of ["navigateTo", "redirectTo", "navigateBack", "reLaunch"]) {
    wx[method] = (options = {}) => navigation.push({ method, ...plain(options) });
  }
  return { wx, storage, storageCalls, navigation, forbidden };
}

// 复制 packaged.test.js 的真实模块/Page harness；所有运行模块只能来自 RELEASE。
function createRuntime(t, storage) {
  const mock = createWx(storage);
  const modules = new Map();
  const timers = new Map();
  const imageReads = [];
  const pages = [];
  let stack = [];
  let captured = null;
  let registrations = 0;
  let sequence = 0;
  let seed = 246813579;
  const math = Object.create(Math);
  math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const schedule = (kind, callback) => { const id = ++sequence; timers.set(id, { kind, callback }); return id; };
  const context = vm.createContext({
    wx: mock.wx, console, Math: math,
    Date: class extends Date { static now() { return 10000; } },
    setTimeout: (callback) => schedule("timeout", callback), clearTimeout: (id) => timers.delete(id),
    setInterval: (callback) => schedule("interval", callback), clearInterval: (id) => timers.delete(id),
    Page(value) { assert.equal(captured, null, "真实入口只允许注册一次 Page"); captured = value; registrations++; },
    App() {}, getCurrentPages: () => stack
  });
  function resolve(request, parent) {
    assert.ok(request.startsWith("."), "只能读取发布根内真实相对模块");
    const candidate = path.resolve(path.dirname(parent), request);
    const filename = [candidate, candidate + ".js", candidate + ".json", path.join(candidate, "index.js")]
      .find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
    assert.ok(filename && filename.startsWith(RELEASE + path.sep), "模块不能越出真实发布根");
    assert.ok(fs.realpathSync(filename).startsWith(RELEASE + path.sep), "模块不能通过链接读取源目录");
    return filename;
  }
  function load(request, parent = path.join(RELEASE, "app.js")) {
    const filename = resolve(request, parent);
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    const source = fs.readFileSync(filename, "utf8");
    if (filename.endsWith(".json")) module.exports = JSON.parse(source);
    else new vm.Script("(function(require,module,exports){\n" + source + "\n})", { filename })
      .runInContext(context, { timeout: 1000 })((child) => load(child, filename), module, module.exports);
    return module.exports;
  }
  const runtime = {
    ...mock, load, timers, imageReads,
    page(route) {
      captured = null;
      const filename = resolve("./" + route, path.join(RELEASE, "app.js"));
      modules.delete(filename);
      const before = registrations;
      load("./" + route);
      assert.equal(registrations, before + 1, "fresh 入口必须再次执行真实 Page 注册");
      assert.ok(captured);
      const instance = captured;
      instance.route = route;
      instance.setData = (patch, callback) => {
        for (const [key, value] of Object.entries(patch)) {
          const segments = key.replace(/\[(\d+)\]/g, ".$1").split(".");
          let target = instance.data;
          for (const segment of segments.slice(0, -1)) target = target[segment];
          target[segments.at(-1)] = clone(value);
        }
        if (callback) callback();
      };
      pages.push(instance);
      return instance;
    },
    setPages(value) { stack = value; },
    frame() {
      const frames = Array.from(timers).filter(([, timer]) => timer.kind === "raf");
      assert.ok(frames.length < 10, "RAF 不能无限堆积");
      for (const [id, timer] of frames) { timers.delete(id); timer.callback(10000); }
    },
    assertNoIO() {
      assert.deepEqual(mock.forbidden, [], "包括被源码 catch 的禁止 API 调用也必须失败");
      assert.ok(mock.storageCalls.every((call) => [PROGRESS_KEY, FX_KEY].includes(call.key)), "不能访问资源缓存或 Web 存储键");
    }
  };
  assert.equal(load("./config").resourceMode, "packaged", "使用发布根真实配置，不覆盖 resourceMode");
  t.after(async () => {
    for (const page of pages) if (page.onUnload && (page._theme || page._redirecting)) page.onUnload();
    await flush();
    assert.equal(timers.size, 0, "卸载后不能遗留 interval、timeout 或 RAF");
    runtime.assertNoIO();
    modules.clear();
  });
  return runtime;
}

async function flush(predicate = () => true) {
  for (let pass = 0; pass < 30; pass++) {
    await Promise.resolve();
    if (pass >= 8 && predicate()) return;
  }
  assert.fail("有界微任务执行后仍未就绪；不等待网络或真实定时器");
}

function canvasFor(game, runtime, tid) {
  const mapping = runtime.load("./generated/packaged-assets");
  const calls = [];
  const context = {};
  for (const method of ["setTransform", "clearRect", "fillRect", "drawImage", "save", "restore", "translate", "scale", "strokeRect", "beginPath", "arc", "fill", "fillText", "rotate"]) {
    context[method] = (...args) => calls.push({ method, args });
  }
  const canvas = {
    getContext(type) { assert.equal(type, "2d"); return context; },
    requestAnimationFrame: (callback) => { const id = Symbol("raf"); runtime.timers.set(id, { kind: "raf", callback }); return id; },
    cancelAnimationFrame: (id) => runtime.timers.delete(id),
    createImage() {
      const image = {};
      Object.defineProperty(image, "src", {
        set(localPath) {
          const meta = mapping.assets[game._page.img];
          assert.equal(localPath, "/" + meta.path);
          assert.equal(meta.themeId, tid);
          assert.ok(localPath.startsWith("/" + mapping.packages[tid].root + "/images/" + tid + "/"), "Canvas 只能读当前主题的分组图片");
          const bytes = fs.readFileSync(path.join(RELEASE, meta.path));
          assert.equal(bytes.length, meta.bytes);
          assert.equal(sha256(bytes), meta.hash);
          assert.deepEqual(jpegSize(bytes), { width: meta.width, height: meta.height });
          Object.assign(image, { width: meta.width, height: meta.height, localPath });
          runtime.imageReads.push({ tid, asset: game._page.img, path: localPath });
          queueMicrotask(() => { if (image.onload) image.onload(); });
        }
      });
      return image;
    }
  };
  const wrap = { left: 10, top: 120, width: 360, height: 560 };
  game.createSelectorQuery = () => {
    let selected;
    let node = false;
    const query = {
      select(value) { selected = value; return query; },
      fields(value) { assert.deepEqual(plain(value), { node: true, size: true }); node = true; return query; },
      boundingClientRect() { return query; },
      exec(callback) {
        assert.ok(["#puzzle-canvas", "#board-wrap"].includes(selected));
        callback([node ? { node: canvas, width: 360, height: 560 } : selected === "#board-wrap" ? wrap :
          { left: 24, top: 132, width: game.data.boardWidth, height: game.data.boardHeight }]);
      }
    };
    return query;
  };
  return { calls, canvas, wrap };
}

function finishThroughTouch(game, moves) {
  const slots = Array.from({ length: game._c * game._r }, (_, index) => index);
  [slots[0], slots[1]] = [slots[1], slots[0]];
  game._slots = slots;
  game._grouping = Core.computeGroups(slots, game._c, game._r);
  game._moves = moves - 1;
  game.setData({ moves: moves - 1 });
  const expected = Core.translateGroup(slots, game._c, game._r, [0], 1, 0);
  assert.ok(Core.isSolved(expected.slots));
  const start = { identifier: 7, clientX: game._bounds.left + game._cellW / 2, clientY: game._bounds.top + game._cellH / 2 };
  const end = { ...start, clientX: start.clientX + game._cellW };
  game.onTouchStart({ touches: [start] });
  assert.deepEqual(plain(game._drag.grp), [0]);
  game.onTouchMove({ touches: [end] });
  game.onTouchEnd({ touches: [], changedTouches: [end] });
  assert.deepEqual(plain(game._slots), expected.slots);
  assert.equal(game.data.moves, moves);
  assert.equal(game.data.completed, true);
  assert.equal(game.data.sheetOpen, true);
  const stars = Core.starsFor(moves, slots.length);
  assert.deepEqual(game.data.winStars, [1, 2, 3].map((id) => ({ id, on: id <= stars })));
  return stars;
}

function tap(key, value) { return { currentTarget: { dataset: { [key]: value } } }; }
function route(mapping, kind, tid) { return mapping.packages[tid].root + "/pages/" + kind + "/index"; }
function chapterUrl(mapping, tid) { return "/" + route(mapping, "chapter", tid) + "?tid=" + encodeURIComponent(tid); }

function checkRelease() {
  const filename = path.join(ROOT, "tools/check-miniprogram.js");
  const module = { exports: {} };
  const localRequire = (name) => {
    if (name === "node:fs") return fs;
    assert.ok(["node:path", "node:vm", "node:crypto"].includes(name), "checker 只能读取既有标准库：" + name);
    return require(name);
  };
  new vm.Script(fs.readFileSync(filename, "utf8"), { filename }).runInNewContext({
    module, exports: module.exports, require: localRequire, __dirname: path.dirname(filename), console
  });
  return plain(module.exports.checkProject(RELEASE, { enforceSourceLimit: true }));
}

test("真实发布根含隐藏文件递归计数 <=490/500，纯运行文件清单无遗漏或陈旧文件，checker 零错误", (t) => {
  const runtime = createRuntime(t);
  const mapping = runtime.load("./generated/packaged-assets");
  const files = filesIn(RELEASE);
  assert.ok(files.length <= 500, "预览上限计数不得应用 packOptions.ignore：" + files.length);
  assert.ok(files.length <= 490, "发布安全预算 <=490：" + files.length);
  assert.ok(files.every((file) => !/(?:^|\/)(?:tests?|tools|scripts)(?:\/|$)|\.genie$|project\.private\.config\.json$|\.DS_Store$/.test(file)), "发布根不得包含 tests/scripts/.genie/privateconfig 或垃圾文件");
  const expected = new Set(["app.js", "app.json", "app.wxss", "config.js", "sitemap.json", "project.config.json", "generated/catalog.js", "generated/puzzle-core.js", "generated/packaged-assets.js"]);
  for (const file of filesIn(path.join(SOURCE, "utils"))) {
    assert.ok(file.endsWith(".js") && !file.includes("/"), "现有 utils 清单应为直接 JS 运行模块");
    expected.add("utils/" + file);
  }
  for (const page of MAIN_PAGES) for (const extension of [".js", ".wxml", ".json", ".wxss"]) expected.add(page + extension);
  for (const file of fs.readdirSync(SOURCE)) if (/^\.wbapp_[A-Za-z0-9_-]+\.privacy\.json$/.test(file)) expected.add(file);
  for (const group of Object.values(mapping.groups)) for (const page of GROUP_PAGES) {
    for (const extension of [".js", ".wxml", ".json"]) expected.add(group.root + "/" + page + extension);
  }
  for (const meta of Object.values(mapping.assets)) expected.add(meta.path);
  for (const file of Object.values(mapping.covers)) expected.add(file);
  assert.deepEqual(files, [...expected].sort(), "每个实际递归文件（含隐藏文件）必须属于独立运行清单");
  const result = checkRelease();
  assert.deepEqual(result.errors, [], "真实 checker 失败：" + JSON.stringify(result.errors));
  assert.equal(result.sourceFileCount, files.length);
  assert.equal(result.sourceFileLimit, 500);
  assert.equal(result.enforceSourceLimit, true);
  assert.equal(result.allPages.length, 34);
  assert.equal(result.mainPages.length, 4);
  assert.equal(result.subpackages.length, 10);
  assert.deepEqual(result.imageCoverage, { assets: 338, covers: 28, originals: 338 });
  const bytes = (names) => names.reduce((sum, file) => sum + fs.statSync(path.join(RELEASE, file)).size, 0);
  assert.equal(result.packageBytes, bytes(result.packagedFiles));
  assert.equal(result.totalPackageBytes, bytes(result.totalPackagedFiles));
  assert.ok(result.packageBytes < 2 * 1024 * 1024);
  assert.ok(result.totalPackageBytes < 20 * 1024 * 1024);
  assert.equal(result.totalPackageBytes, result.packageBytes + result.subpackages.reduce((sum, pack) => sum + pack.bytes, 0));
  for (const pack of result.subpackages) {
    assert.ok(pack.bytes < 2 * 1024 * 1024, "每个真实分包 <2MiB：" + pack.name);
    const actualBytes = bytes(files.filter((file) => file.startsWith(pack.root + "/")));
    assert.equal(pack.bytes, actualBytes);
    assert.equal(mapping.packageBytes[pack.name], actualBytes);
  }
  t.diagnostic("真实发布输出：" + files.length + "/500 文件；主包=" + result.packageBytes + "，总包=" + result.totalPackageBytes + " 字节；" + result.subpackages.map((pack) => pack.name + "=" + pack.bytes).join("，"));
});

test("schema1 的 10 普通 groups/28 themes/34 pages 一一对应，wrapper 三文件且全局仅导入一次主模板样式", (t) => {
  const runtime = createRuntime(t);
  const mapping = runtime.load("./generated/packaged-assets");
  const app = JSON.parse(read("app.json"));
  assert.equal(mapping.schemaVersion, 1);
  assert.deepEqual(app.pages, MAIN_PAGES);
  assert.equal(app.lazyCodeLoading, "requiredComponents");
  assert.equal(app.subPackages.length, 10);
  assert.deepEqual(Object.keys(mapping.groups), Array.from({ length: 10 }, (_, index) => "g" + String(index + 1).padStart(2, "0")));
  assert.deepEqual(Object.keys(mapping.packages).sort(), MANIFEST.themes.map((theme) => theme.id).sort());
  const allThemes = [];
  for (const pack of app.subPackages) {
    assert.notEqual(pack.independent, true, "普通分包复用主包工厂");
    assert.equal(pack.root, "groups/" + pack.name);
    assert.deepEqual(pack.pages, GROUP_PAGES);
    const group = mapping.groups[pack.name];
    assert.equal(group.root, pack.root);
    assert.deepEqual(plain(group.pages), GROUP_PAGES);
    assert.ok(group.themeIds.length >= 2 && group.themeIds.length <= 3);
    allThemes.push(...group.themeIds);
    for (const tid of group.themeIds) assert.deepEqual(plain(mapping.packages[tid]), { root: pack.root, name: pack.name, pages: GROUP_PAGES });
    for (const kind of KINDS) {
      const base = pack.root + "/pages/" + kind + "/index";
      for (const extension of [".js", ".wxml", ".json"]) assert.ok(fs.statSync(path.join(RELEASE, base + extension)).isFile());
      assert.equal(fs.existsSync(path.join(RELEASE, base + ".wxss")), false, "wrapper 样式应回退 app.wxss");
      assert.match(read(base + ".js"), new RegExp("const createPage = require\\(['\"]\\.\\./\\.\\./\\.\\./\\.\\./utils/" + kind + "-page['\"]\\)"));
      assert.match(read(base + ".js"), new RegExp("Page\\(createPage\\(undefined, ['\"]" + pack.root + "['\"]\\)\\)"));
      assert.equal(read(base + ".wxml").trim(), '<include src="../../../../pages/' + kind + '/index.wxml" />');
      assert.deepEqual(fs.readFileSync(path.join(RELEASE, base + ".json")), fs.readFileSync(path.join(SOURCE, "pages/" + kind + "/index.json")));
      const first = runtime.page(base);
      const second = runtime.page(base);
      assert.notEqual(first, second);
      assert.notEqual(first.data, second.data, "不能深复制 data 来掩盖工厂共享对象");
      first.data.title = "实例隔离哨兵";
      assert.notEqual(second.data.title, first.data.title);
      first.onLoad({ tid: group.themeIds[0] });
      second.onLoad({ tid: group.themeIds[1] });
      assert.equal(first._theme.id, group.themeIds[0]);
      assert.equal(second._theme.id, group.themeIds[1]);
      if (kind === "game") {
        assert.notEqual(first._effects, second._effects);
        first._effects.push({ sentinel: true });
        assert.equal(second._effects.length, 0);
      } else {
        const jobs = kind === "chapter" ? "_thumbJobs" : "_jobs";
        assert.notEqual(first[jobs], second[jobs]);
        first[jobs].add("实例任务哨兵");
        assert.equal(second[jobs].size, 0);
        assert.notEqual(first.data[kind === "chapter" ? "nodes" : "pages"], second.data[kind === "chapter" ? "nodes" : "pages"]);
        if (kind === "reader") assert.notEqual(first._pins, second._pins);
      }
    }
  }
  assert.equal(new Set(allThemes).size, 28);
  assert.deepEqual(allThemes.slice().sort(), MANIFEST.themes.map((theme) => theme.id).sort());
  const imports = KINDS.map((kind) => '@import "pages/' + kind + '/index.wxss";').join("\n") + "\n";
  assert.equal(read("app.wxss"), imports + fs.readFileSync(path.join(SOURCE, "app.wxss"), "utf8"), "只在顶端增加三个主模板导入，不修改既有全局样式");
  assert.equal((read("app.wxss").match(/@import\s/g) || []).length, 3);
  for (const [kind, selectors] of [
    ["game", [".screen.game-screen", ".topbar.game-topbar"]],
    ["reader", [".screen.reader-screen", ".topbar.reader-topbar"]],
    ["chapter", [".button.read-button"]]
  ]) {
    const css = read("pages/" + kind + "/index.wxss");
    for (const selector of selectors) assert.ok(css.includes(selector + " {"), "全局导入后仍应由更高优先级页面样式覆盖基础规则：" + selector);
  }
  for (const kind of KINDS) {
    assert.deepEqual(filesIn(RELEASE).filter((file) => file.endsWith(".wxss") && file.includes("/" + kind + "/")), ["pages/" + kind + "/index.wxss"]);
  }
  assert.deepEqual(runtime.navigation, []);
});

test("338 张关卡 JPEG 逐项与原 WebP/旧派生 JPEG 哈希尺寸对应，28 covers 原字节保留，source map/Core 不变", (t) => {
  const runtime = createRuntime(t);
  const mapping = runtime.load("./generated/packaged-assets");
  const catalog = runtime.load("./generated/catalog");
  assert.equal(sha256(fs.readFileSync(path.join(SOURCE, "generated/packaged-assets.js"))), "72084efe0ac4403d29c9c92d4a91bf7764bad1a6f42d984d4b213c9c449d6ad7", "原始 source map 不得改为分组 map");
  assert.equal(ORIGINAL_MAP.groups, undefined);
  assert.equal(Object.keys(ORIGINAL_MAP.packages).length, 28);
  assert.equal(sha256(fs.readFileSync(path.join(ROOT, "shared/puzzle-core.js"))), "2d681bd426760c21b36af2394bc3e8a739b2084a427f82aff126fca7bd1915d9");
  for (const file of ["generated/catalog.js", "generated/puzzle-core.js", "app.js", "config.js", "sitemap.json", "project.config.json", ...MAIN_PAGES.flatMap((page) => [".js", ".wxml", ".wxss", ".json"].map((extension) => page + extension)), ...filesIn(path.join(SOURCE, "utils")).map((file) => "utils/" + file)]) {
    assert.deepEqual(fs.readFileSync(path.join(RELEASE, file)), fs.readFileSync(path.join(SOURCE, file)), "主包共享文件必须逐字节保持：" + file);
  }
  assert.deepEqual(fs.readFileSync(path.join(RELEASE, "generated/puzzle-core.js")), fs.readFileSync(path.join(ROOT, "shared/puzzle-core.js")));
  assert.equal(mapping.sourceHash, sha256(MANIFEST_BYTES));
  assert.equal(catalog.sourceHash, mapping.sourceHash);
  assert.equal(mapping.sourceHash, ORIGINAL_MAP.sourceHash);
  assert.deepEqual(plain(mapping.transform), ORIGINAL_MAP.transform);
  const payload = plain(mapping);
  delete payload.contentVersion;
  assert.equal(mapping.contentVersion, sha256(JSON.stringify(payload)).slice(0, 16));
  const assets = MANIFEST.themes.flatMap((theme) => theme.pages.map((page) => page.img));
  assert.equal(assets.length, 338);
  assert.deepEqual(Object.keys(mapping.assets).sort(), assets.slice().sort());
  assert.deepEqual(Object.keys(catalog.assets).sort(), assets.slice().sort());
  assert.deepEqual(plain(catalog.themes), MANIFEST.themes.map((theme) => ({
    ...theme, pages: theme.pages.map((page, index) => ({ ...page, id: page.id || theme.id + "/" + String(index + 1).padStart(2, "0") }))
  })));
  const covered = [];
  for (const theme of MANIFEST.themes) for (const [index, page] of theme.pages.entries()) {
    const original = fs.readFileSync(path.join(ROOT, page.img));
    const prior = ORIGINAL_MAP.assets[page.img];
    const meta = mapping.assets[page.img];
    const relative = mapping.packages[theme.id].root + "/images/" + theme.id + "/p" + String(index + 1).padStart(2, "0") + ".jpg";
    assert.equal(prior.path, "stories/" + theme.id + "/images/p" + String(index + 1).padStart(2, "0") + ".jpg");
    assert.equal(meta.path, relative);
    assert.equal(meta.themeId, theme.id);
    assert.deepEqual({ ...plain(meta), path: prior.path }, prior, "仅路径允许变化，不重压缩或改元数据：" + page.img);
    assert.equal(meta.sourceHash, sha256(original));
    assert.equal(meta.sourceHash, catalog.assets[page.img].hash);
    assert.equal(original.length, catalog.assets[page.img].bytes);
    assert.equal(createHash("md5").update(original).digest("hex"), catalog.assets[page.img].md5);
    assert.deepEqual(webpSize(original), { width: meta.sourceWidth, height: meta.sourceHeight });
    const jpeg = fs.readFileSync(path.join(RELEASE, relative));
    assert.deepEqual(jpeg, fs.readFileSync(path.join(SOURCE, prior.path)), "旧28分包散图仍在源目录且原字节拷贝");
    assert.equal(jpeg.length, meta.bytes);
    assert.equal(sha256(jpeg), meta.hash);
    assert.deepEqual(jpegSize(jpeg), { width: meta.width, height: meta.height });
    assert.ok(meta.height <= Math.min(600, meta.sourceHeight));
    assert.ok(Math.abs(meta.width - meta.sourceWidth * meta.height / meta.sourceHeight) <= 1);
    covered.push(relative);
  }
  assert.equal(new Set(covered).size, 338);
  assert.deepEqual(filesIn(RELEASE).filter((file) => /^groups\/.*\/images\//.test(file)), covered.sort(), "所有实际图片被覆盖，无映射遗漏/额外图片");
  assert.deepEqual(plain(mapping.covers), ORIGINAL_MAP.covers);
  assert.deepEqual(Object.keys(mapping.covers).sort(), MANIFEST.themes.map((theme) => theme.id).sort());
  for (const theme of MANIFEST.themes) {
    const file = "assets/covers/" + theme.id + ".jpg";
    assert.equal(mapping.covers[theme.id], file);
    const bytes = fs.readFileSync(path.join(RELEASE, file));
    assert.deepEqual(bytes, fs.readFileSync(path.join(SOURCE, file)));
    assert.ok(jpegSize(bytes).height <= 180);
  }
  const sourceImages = filesIn(path.join(SOURCE, "stories")).filter((file) => file.endsWith(".jpg")).map((file) => "stories/" + file);
  assert.deepEqual(sourceImages, Object.values(ORIGINAL_MAP.assets).map((meta) => meta.path).sort(), "源码旧28分包图片不能删除");
});

test("338 packaged 资源 API 只映射真实 release 文件，不访问网络/FSM/loadSubpackage 或资源存储", async (t) => {
  const runtime = createRuntime(t);
  const resources = runtime.load("./utils/resources");
  const content = runtime.load("./utils/content");
  const mapping = runtime.load("./generated/packaged-assets");
  assert.equal(Object.keys(mapping.assets).length, 338);
  for (const [asset, meta] of Object.entries(mapping.assets)) {
    const expected = "/" + meta.path;
    assert.equal(resources.url(asset), expected);
    assert.equal(resources.cached(asset), expected);
    assert.equal(content.src(asset), expected);
    assert.equal(await resources.ensure(asset), expected);
    assert.equal(await resources.ensure(asset), expected);
    assert.equal(resources.aspect(asset), meta.sourceWidth / meta.sourceHeight);
    resources.pin(asset); resources.unpin(asset);
  }
  resources.prefetch(Object.keys(mapping.assets));
  assert.deepEqual(runtime.storageCalls, []);
  const invalid = "images/not-a-theme/p01.webp";
  for (const method of ["url", "cached", "aspect"]) assert.throws(() => resources[method](invalid), /没有分包映射/);
  await assert.rejects(resources.ensure(invalid), /没有分包映射/);
});

test("全部28主题均可由同组 wrapper onLoad({tid}) 选择，非法 tid 默认组首项，有效跨组 tid 拒绝且不读图", async (t) => {
  const runtime = createRuntime(t);
  const mapping = runtime.load("./generated/packaged-assets");
  const resources = runtime.load("./utils/resources");
  const accesses = [];
  let currentTid;
  for (const method of ["url", "cached", "ensure", "prefetch", "pin", "unpin", "aspect"]) {
    const original = resources[method];
    resources[method] = (value, ...args) => {
      for (const asset of Array.isArray(value) ? value : [value]) if (asset) {
        assert.equal(mapping.assets[asset].themeId, currentTid, "不能读同组其他主题或跨组图片：" + asset);
        accesses.push({ method, asset });
      }
      return original(value, ...args);
    };
  }
  for (const group of Object.values(mapping.groups)) {
    for (const tid of group.themeIds) for (const kind of KINDS) {
      currentTid = tid;
      const page = runtime.page(route(mapping, kind, tid));
      page.onLoad({ tid, lv: "1", index: "0" });
      assert.equal(page._theme.id, tid);
      assert.equal(page._redirecting, false);
      if (kind !== "game") page.onShow();
      await flush();
      page.onUnload();
    }
    for (const invalid of [undefined, null, "", "不存在", "../../evil", "raccoon?tid=classic", { id: group.themeIds[1] }]) for (const kind of KINDS) {
      currentTid = group.themeIds[0];
      const page = runtime.page(group.root + "/pages/" + kind + "/index");
      page.onLoad({ tid: invalid });
      assert.equal(page._theme.id, currentTid, "无效主题回退必须是当前组首项而非全局首主题");
      page.onUnload();
    }
    const other = MANIFEST.themes.find((theme) => !group.themeIds.includes(theme.id)).id;
    for (const kind of KINDS) {
      const page = runtime.page(group.root + "/pages/" + kind + "/index");
      const before = accesses.length;
      const storageBefore = runtime.storageCalls.length;
      assert.throws(() => page.onLoad({ tid: other }), /故事主题不属于分组/);
      assert.equal(page._theme, undefined);
      assert.equal(accesses.length, before, "拒绝跨组 tid 不得访问资源");
      assert.equal(runtime.storageCalls.length, storageBefore);
    }
  }
  assert.ok(accesses.length >= 28);
  assert.deepEqual(runtime.navigation, []);
});

test("导航动态使用 groups map root，34 声明路由覆盖全部主题；主包 deep redirect 后生命周期不读图", (t) => {
  const runtime = createRuntime(t);
  const mapping = runtime.load("./generated/packaged-assets");
  const navigation = runtime.load("./utils/navigation");
  const app = JSON.parse(read("app.json"));
  const declared = new Set([...app.pages, ...app.subPackages.flatMap((pack) => pack.pages.map((page) => pack.root + "/" + page))]);
  assert.equal(declared.size, 34);
  for (const theme of MANIFEST.themes) for (const kind of KINDS) {
    const expected = route(mapping, kind, theme.id);
    assert.equal(navigation.route(kind, theme.id), expected);
    assert.ok(declared.has(expected));
    const caption = "a&b=?中文";
    assert.equal(navigation.url(kind, theme.id, { tid: "../../evil", lv: 2, caption, nil: null, absent: undefined }),
      "/" + expected + "?tid=" + theme.id + "&lv=2&caption=" + encodeURIComponent(caption));
  }
  const resources = runtime.load("./utils/resources");
  const forbidden = [];
  for (const method of ["url", "cached", "ensure", "prefetch", "pin", "unpin", "aspect"]) resources[method] = () => {
    forbidden.push(method); throw new Error("主包兼容入口不得读取资源");
  };
  for (const tid of [...MANIFEST.themes.map((theme) => theme.id), "../../evil", undefined]) for (const kind of KINDS) {
    const page = runtime.page("pages/" + kind + "/index");
    page.createSelectorQuery = () => { forbidden.push("Canvas"); throw new Error("主包兼容入口不能查询 Canvas"); };
    const before = plain(page.data);
    page.onLoad({ tid, lv: "2", index: "1" });
    const selected = MANIFEST.themes.some((theme) => theme.id === tid) ? tid : MANIFEST.themes[0].id;
    assert.deepEqual(runtime.navigation.at(-1), { method: "redirectTo", url: "/" + route(mapping, kind, selected) + "?tid=" + selected + "&lv=2&index=1" });
    assert.equal(page._redirecting, true);
    assert.equal(page._theme, undefined);
    for (const lifecycle of ["onShow", "onReady", "onHide", "onResize", "onUnload"]) if (page[lifecycle]) page[lifecycle]({ size: { windowHeight: 844 } });
    assert.deepEqual(plain(page.data), before);
    assert.equal(page._canvas, undefined);
  }
  assert.deepEqual(forbidden, []);
  assert.deepEqual(runtime.imageReads, []);
  assert.deepEqual(runtime.storageCalls, []);
  const tid = MANIFEST.themes[0].id;
  const pack = mapping.packages[tid];
  const root = pack.root;
  pack.root = "groups/../evil";
  assert.throws(() => navigation.route("game", tid), /故事分包未配置/);
  pack.root = root;
  const pages = pack.pages;
  pack.pages = [];
  assert.throws(() => navigation.url("reader", tid), /故事分包未配置/);
  pack.pages = pages;
  mapping.schemaVersion = 999;
  assert.throws(() => navigation.route("chapter", tid), /故事分包未配置/);
  mapping.schemaVersion = 1;
});

test("首页28 covers 原主包路径正确且点击进入动态 group chapter，不加载故事图", (t) => {
  const runtime = createRuntime(t);
  const content = runtime.load("./utils/content");
  const mapping = runtime.load("./generated/packaged-assets");
  const resources = runtime.load("./utils/resources");
  const ensure = resources.ensure;
  const ensureCalls = [];
  resources.ensure = (asset) => { ensureCalls.push(asset); return ensure(asset); };
  const home = runtime.page("pages/home/index");
  home.onLoad(); home.onShow();
  assert.equal(home.data.themes.length, 28);
  assert.equal(home.data.themes.reduce((sum, theme) => sum + theme.total, 0), 338);
  for (const [index, theme] of MANIFEST.themes.entries()) {
    const projected = home.data.themes[index];
    const expected = "/assets/covers/" + theme.id + ".jpg";
    assert.equal(projected.id, theme.id);
    assert.equal(projected.cover, expected);
    assert.equal(content.cover(theme.id), expected);
    assert.equal(mapping.covers[theme.id], expected.slice(1));
    assert.notEqual(projected.cover, content.src(theme.cover));
    assert.equal(projected.done, 0); assert.equal(projected.percent, 0); assert.equal(projected.finished, false);
    home.onCoverLoad(tap("tid", theme.id));
    home.onThemeTap(tap("tid", theme.id));
    assert.deepEqual(runtime.navigation.at(-1), { method: "navigateTo", url: chapterUrl(mapping, theme.id) });
  }
  assert.deepEqual(ensureCalls, []);
  assert.deepEqual(runtime.imageReads, []);
});

test("全部主题 chapter/game/reader 路由携带 tid，已解锁未通关可阅读，读图和翻页不改变进度", async (t) => {
  const runtime = createRuntime(t);
  const progress = runtime.load("./utils/progress");
  const mapping = runtime.load("./generated/packaged-assets");
  const resources = runtime.load("./utils/resources");
  const ensure = resources.ensure;
  const ensureCalls = [];
  let currentTid;
  resources.ensure = (asset) => {
    assert.equal(mapping.assets[asset].themeId, currentTid);
    ensureCalls.push(asset);
    return ensure(asset);
  };
  for (const theme of MANIFEST.themes) {
    const tid = currentTid = theme.id;
    progress.complete(tid, 1, 2);
    const before = clone(runtime.storage.get(PROGRESS_KEY));
    const writesBefore = runtime.storageCalls.filter((call) => call.method === "set").length;
    const chapter = runtime.page(route(mapping, "chapter", tid));
    chapter.onLoad({ tid }); chapter.onShow();
    assert.equal(chapter.data.total, theme.pages.length);
    assert.equal(chapter.data.nodes[0].state, "done");
    assert.equal(chapter.data.nodes[0].starsText, "★★");
    assert.equal(chapter.data.nodes[0].thumb, "/" + mapping.assets[theme.pages[0].img].path);
    assert.equal(chapter.data.nodes[1].state, "current");
    assert.equal(chapter.data.nodes[1].done, false);
    assert.ok(chapter.data.nodes.slice(2).every((node) => node.state === "locked" && node.thumb === ""));
    const navigationBefore = runtime.navigation.length;
    for (const lv of [0, "坏参数", 1.5, 3, theme.pages.length + 1]) chapter.onLevelTap(tap("lv", lv));
    assert.equal(runtime.navigation.length, navigationBefore);
    chapter.onLevelTap(tap("lv", "2"));
    assert.deepEqual(runtime.navigation.at(-1), { method: "navigateTo", url: "/" + route(mapping, "game", tid) + "?tid=" + tid + "&lv=2" });
    chapter.onRead();
    assert.deepEqual(runtime.navigation.at(-1), { method: "navigateTo", url: "/" + route(mapping, "reader", tid) + "?tid=" + tid + "&index=1" });
    const reader = runtime.page(route(mapping, "reader", tid));
    reader.onLoad({ tid, index: "1" }); reader.onShow();
    await flush();
    assert.equal(reader._theme.id, tid);
    assert.equal(reader.data.pageNumber, 2);
    assert.equal(reader.data.currentUnlocked, true, "解锁但无星级的第二页可阅读");
    assert.equal(reader.data.caption, theme.pages[1].caption || "");
    assert.ok(reader.data.pages.slice(2).every((page) => !page.unlocked && page.src === "" && page.caption === ""));
    for (const page of reader.data.pages.slice(0, 2)) assert.equal(page.src, "/" + mapping.assets[page.asset].path);
    const callsBeforeLocked = ensureCalls.length;
    reader.onPageChange({ detail: { current: 2 } });
    await flush();
    assert.equal(reader.data.currentUnlocked, false);
    assert.equal(reader.data.caption, "");
    assert.ok(ensureCalls.slice(callsBeforeLocked).every((asset) => asset === theme.pages[1].img));
    const current = reader.data.current;
    reader.onPageChange({ detail: { current: 999 } });
    assert.equal(reader.data.current, current);
    reader.onPageChange({ detail: { current: 0 } });
    chapter.onThumbnailLoad(tap("index", "0"));
    await flush();
    assert.deepEqual(plain(progress.theme(tid).stars), { 1: 2 });
    assert.deepEqual(runtime.storage.get(PROGRESS_KEY), before);
    assert.equal(runtime.storageCalls.filter((call) => call.method === "set").length, writesBefore, "阅读不能以写入相同值掩盖副作用");
    chapter.onUnload(); reader.onUnload();
  }
  assert.ok(ensureCalls.length >= 56);
  for (const asset of ensureCalls) {
    const theme = MANIFEST.themes.find((item) => item.id === mapping.assets[asset].themeId);
    assert.ok(theme.pages.slice(0, 2).some((page) => page.img === asset), "第三页未解锁不得读图");
  }
});

test("同 route 不同 tid 不能 navigateBack，真实同主题 chapter 栈可返回，无章节栈正确 redirect", (t) => {
  const runtime = createRuntime(t);
  const mapping = runtime.load("./generated/packaged-assets");
  for (const theme of MANIFEST.themes) {
    const tid = theme.id;
    const group = mapping.groups[mapping.packages[tid].name];
    const other = group.themeIds.find((id) => id !== tid);
    const chapter = runtime.page(route(mapping, "chapter", tid));
    chapter.onLoad({ tid });
    const otherChapter = runtime.page(route(mapping, "chapter", other));
    otherChapter.onLoad({ tid: other });
    assert.equal(chapter.route, otherChapter.route, "必须用真实同组同路由不同主题案例");
    for (const kind of ["game", "reader"]) {
      const page = runtime.page(route(mapping, kind, tid));
      page.onLoad({ tid });
      const back = () => kind === "game" ? page.onChooseChapter() : page.onBack();
      for (const previous of [chapter, { route: chapter.route, options: { tid } }]) {
        runtime.setPages([previous, page]); back();
        assert.deepEqual(runtime.navigation.at(-1), { method: "navigateBack" });
      }
      for (const stack of [[otherChapter, page], [{ route: chapter.route, options: { tid: other } }, page], [{ route: "pages/home/index" }, page], [page]]) {
        runtime.setPages(stack); back();
        assert.deepEqual(runtime.navigation.at(-1), { method: "redirectTo", url: chapterUrl(mapping, tid) });
      }
    }
    runtime.setPages([{ route: "pages/home/index" }, chapter]); chapter.onBack();
    assert.deepEqual(runtime.navigation.at(-1), { method: "navigateBack" });
    runtime.setPages([chapter]); chapter.onBack();
    assert.deepEqual(runtime.navigation.at(-1), { method: "reLaunch", url: "/pages/home/index" });
  }
});

test("每group真实 game onReady 校验 JPEG 哈希/头/尺寸和 pieceId 切片，再触摸获胜评分、next/replay 留在同theme同path", async (t) => {
  const runtime = createRuntime(t);
  const mapping = runtime.load("./generated/packaged-assets");
  const progress = runtime.load("./utils/progress");
  const cases = Object.values(mapping.groups).map((group) => ({ theme: MANIFEST.themes.find((theme) => theme.id === group.themeIds.at(-1)), lv: 1 }));
  const rounded = MANIFEST.themes.flatMap((theme) => theme.pages.map((page, index) => ({ theme, lv: index + 1, meta: mapping.assets[page.img] })))
    .find(({ meta }) => meta.width / meta.height !== meta.sourceWidth / meta.sourceHeight);
  assert.ok(rounded, "必须覆盖真实 JPEG 缩放舍入案例");
  cases.push(rounded);
  const coveredGroups = new Set();
  for (const { theme, lv } of cases) {
    const tid = theme.id;
    const gameRoute = route(mapping, "game", tid);
    coveredGroups.add(mapping.packages[tid].name);
    progress.reset();
    if (lv > 1) progress.complete(tid, lv - 1, 2);
    const game = runtime.page(gameRoute);
    const drawing = canvasFor(game, runtime, tid);
    game.onLoad({ tid, lv: String(lv) });
    assert.equal(game._theme.id, tid);
    assert.equal(game._lv, lv);
    game.onReady(); await flush(() => game._ready);
    assert.equal(game.data.loading, false);
    const meta = mapping.assets[theme.pages[lv - 1].img];
    assert.equal(game._image.localPath, "/" + meta.path);
    const aspect = meta.sourceWidth / meta.sourceHeight;
    assert.equal(game._aspect, aspect, "沿用原 WebP 比例，不以 JPEG 缩放舍入比例代替");
    const grid = Core.adaptiveGrid(game._page.c, game._page.r, drawing.wrap.width - 8, drawing.wrap.height - 8, aspect);
    const size = Core.fitSize(drawing.wrap.width - 8, drawing.wrap.height - 8, aspect);
    assert.deepEqual({ c: game._c, r: game._r }, grid);
    assert.equal(game._width, Math.floor(size.width)); assert.equal(game._height, Math.floor(size.height));
    assert.equal(Core.isSolved(game._slots), false);
    runtime.frame();
    const slices = drawing.calls.filter((call) => call.method === "drawImage");
    assert.equal(slices.length, game._slots.length);
    assert.ok(game._slots.some((pieceId, position) => pieceId !== position), "pieceId 检验不得被已解棋盘掩盖");
    slices.forEach((call, position) => {
      const rect = Core.sliceRect(game._slots[position], grid.c, grid.r, meta.width, meta.height);
      const rc = Core.rcOf(position, grid.c);
      assert.equal(call.args[0], game._image);
      assert.deepEqual(call.args.slice(1), [rect.sx, rect.sy, rect.sw, rect.sh, rc.col * game._cellW, rc.row * game._cellH, game._cellW, game._cellH]);
    });
    const sameImage = game._image;
    for (const [factor, expectedStars] of [[3, 1], [2, 2], [1, 3]]) {
      const stars = finishThroughTouch(game, Math.ceil(game._slots.length * factor));
      assert.equal(stars, expectedStars);
      assert.equal(progress.theme(tid).stars[lv], expectedStars);
      assert.equal(progress.theme(tid).unlocked, lv + 1);
      assert.equal(game._runningSince, null);
      const readsBefore = runtime.imageReads.length;
      game.onReplay();
      assert.equal(game.route, gameRoute);
      assert.equal(game._theme.id, tid); assert.equal(game._lv, lv);
      assert.equal(game._image, sameImage);
      assert.equal(game._image.localPath, "/" + meta.path);
      assert.equal(game.data.moves, 0); assert.equal(game.data.completed, false);
      assert.equal(Core.isSolved(game._slots), false);
      assert.equal(runtime.imageReads.length, readsBefore);
    }
    finishThroughTouch(game, game._slots.length * 3);
    assert.equal(progress.theme(tid).stars[lv], 3, "低分重玩不能降低最高星级");
    game.onNext(); await flush(() => game._ready && game._lv === lv + 1);
    assert.equal(game.route, gameRoute);
    assert.equal(game._theme.id, tid);
    assert.equal(game._page.img, theme.pages[lv].img);
    assert.equal(game._image.localPath, "/" + mapping.assets[theme.pages[lv].img].path);
    assert.ok(game._image.localPath.startsWith("/" + mapping.packages[tid].root + "/images/" + tid + "/"));
    assert.equal(game.data.moves, 0); assert.equal(game.data.completed, false);
    const token = game._loadToken;
    game.onNext(); assert.equal(game._loadToken, token, "未获胜不能下一关");
    const nextImage = game._image;
    game.onReplay();
    assert.equal(game._theme.id, tid); assert.equal(game._lv, lv + 1);
    assert.equal(game.route, gameRoute); assert.equal(game._image, nextImage);
    game.onHide();
    assert.equal([...runtime.timers.values()].some((timer) => timer.kind === "raf" || timer.kind === "interval"), false);
    game.onShow();
    assert.ok([...runtime.timers.values()].some((timer) => timer.kind === "raf"));
    game.onUnload(); assert.equal(runtime.timers.size, 0);
  }
  assert.equal(coveredGroups.size, 10);
  assert.equal(runtime.imageReads.length, cases.length * 2, "只加载当前关卡和同主题下一关，不用 Canvas 预读其他图");
  assert.deepEqual(runtime.navigation, [], "重玩/下一关不能跨组或跨主题导航");
  t.diagnostic("真实 Canvas/触摸覆盖：10 groups + 1 缩放舍入案例；" + runtime.imageReads.length + " 次 JPEG 读图，33 次评分档位验证。");
});
