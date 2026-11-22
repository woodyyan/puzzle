"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHash } = require("node:crypto");
const ROOT = path.resolve(__dirname, "../..");
const CLIENT = path.join(ROOT, "wechat-client");
const Core = require(path.join(ROOT, "shared/puzzle-core.js"));
const { buildCatalog, serialize } = require(path.join(ROOT, "tools/sync-content.js"));
const MANIFEST_BYTES = fs.readFileSync(path.join(ROOT, "manifest.json"));
const MANIFEST = JSON.parse(MANIFEST_BYTES);
const KINDS = ["chapter", "game", "reader"];
const MAIN_PAGES = ["pages/home/index", ...KINDS.map((kind) => "pages/" + kind + "/index")];
const PROGRESS_KEY = "puzzle_wechat_progress_v1";
const ASSET_KEY = "puzzle_wechat_assets_v1";
const clone = (value) => value === undefined ? undefined : structuredClone(value);
const plain = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (relative) => fs.readFileSync(path.join(CLIENT, relative), "utf8");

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

// 与生成器 json.dumps(sort_keys=True) 相同的 ASCII 映射序列化，不执行 Python 或重编码图片。
function mapPayload(value) {
  if (Array.isArray(value)) return "[" + value.map(mapPayload).join(", ") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ": " + mapPayload(value[key])).join(", ") + "}";
  }
  return JSON.stringify(value);
}

function createWx(storage = new Map()) {
  const forbidden = [];
  const navigation = [];
  const storageCalls = [];
  const wx = {
    env: { USER_DATA_PATH: "/memory/packaged-userfiles" },
    getStorageSync(key) { storageCalls.push({ method: "get", key }); return clone(storage.get(key)); },
    setStorageSync(key, value) { storageCalls.push({ method: "set", key }); storage.set(key, clone(value)); },
    removeStorageSync(key) { storageCalls.push({ method: "remove", key }); storage.delete(key); },
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 })
  };
  for (const method of ["request", "downloadFile", "getFileSystemManager", "loadSubpackage"]) {
    wx[method] = () => { forbidden.push(method); throw new Error("packaged 禁止调用 wx." + method); };
  }
  for (const method of ["navigateTo", "redirectTo", "navigateBack", "reLaunch"]) {
    wx[method] = (options = {}) => navigation.push({ method, ...plain(options) });
  }
  return { wx, storage, storageCalls, navigation, forbidden };
}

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
    assert.ok(request.startsWith("."), "只能读取客户端真实相对模块");
    const candidate = path.resolve(path.dirname(parent), request);
    const filename = [candidate, candidate + ".js", candidate + ".json", path.join(candidate, "index.js")]
      .find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
    assert.ok(filename && filename.startsWith(CLIENT + path.sep), "模块不能越出客户端根目录");
    return filename;
  }
  function load(request, parent = path.join(CLIENT, "app.js")) {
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
      const filename = resolve("./" + route, path.join(CLIENT, "app.js"));
      modules.delete(filename);
      const before = registrations;
      load("./" + route);
      assert.equal(registrations, before + 1, "fresh 入口必须再次执行真实 Page 注册");
      assert.ok(captured);
      // 不复制工厂 data，以便真正发现缓存工厂返回共享对象的问题。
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
      assert.equal(mock.storageCalls.some((call) => call.key === ASSET_KEY), false, "不能读取或持久化 local 资源缓存索引");
    }
  };
  assert.equal(load("./config").resourceMode, "packaged", "VM 必须使用真实默认配置，不覆盖 resourceMode");
  t.after(async () => {
    for (const page of pages) if (page.onUnload) page.onUnload();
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
  assert.fail("有界微任务执行后仍未就绪；不等待 HTTP 或真实定时器");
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
          assert.ok(localPath.startsWith("/stories/" + tid + "/images/"), "Canvas 只能读当前故事分包图片");
          const bytes = fs.readFileSync(path.join(CLIENT, meta.path));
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

function chapterUrl(tid) { return "/stories/" + tid + "/pages/chapter/index?tid=" + encodeURIComponent(tid); }

test("packaged 默认配置与全部 338 资源 url/cached/ensure 不使用网络、FSM、缓存或 loadSubpackage", async (t) => {
  const runtime = createRuntime(t);
  const resources = runtime.load("./utils/resources");
  const content = runtime.load("./utils/content");
  const mapping = runtime.load("./generated/packaged-assets");
  assert.equal(runtime.load("./config").resourceBase, "http://127.0.0.1:8787", "保留 localhost 开发开关");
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
  runtime.assertNoIO();
  assert.deepEqual(runtime.storageCalls, [], "纯 packaged 资源操作无需任何 wx storage");
  assert.deepEqual(runtime.navigation, []);
  const invalid = "images/not-a-theme/p01.webp";
  assert.throws(() => resources.url(invalid), /没有分包映射/);
  assert.throws(() => resources.cached(invalid), /没有分包映射/);
  assert.throws(() => resources.aspect(invalid), /没有分包映射/);
  await assert.rejects(resources.ensure(invalid), /没有分包映射/);
});

test("原始 WebP、catalog 与 JPEG 映射的真实字节/尺寸/来源摘要/版本一致，不修改原图", (t) => {
  const runtime = createRuntime(t);
  const catalog = runtime.load("./generated/catalog");
  const mapping = runtime.load("./generated/packaged-assets");
  const rebuilt = buildCatalog();
  assert.deepEqual(plain(catalog), rebuilt);
  assert.equal(read("generated/catalog.js"), serialize(rebuilt));
  // 未提供改动前独立摘要：这里只证明当前原文件与同步产物一致，不声称历史不变性。
  assert.equal(catalog.sourceHash, sha256(MANIFEST_BYTES));
  assert.equal(mapping.sourceHash, catalog.sourceHash);
  assert.equal(catalog.contentVersion, sha256(JSON.stringify({ schemaVersion: catalog.schemaVersion, themes: catalog.themes, assets: catalog.assets })).slice(0, 16));
  assert.equal(mapping.schemaVersion, 1);
  assert.deepEqual(plain(mapping.transform), { format: "jpeg", maxHeight: 600, quality: 72, subsampling: 2, crop: false });
  const payload = plain(mapping);
  delete payload.contentVersion;
  assert.equal(mapping.contentVersion, sha256(mapPayload(payload)).slice(0, 16), "映射版本按实际生成器序列化校验，不能混同 catalog 版本");
  const expectedAssets = MANIFEST.themes.flatMap((theme) => theme.pages.map((page) => page.img));
  assert.equal(expectedAssets.length, 338);
  assert.deepEqual(Object.keys(mapping.assets).sort(), expectedAssets.slice().sort());
  const paths = new Set();
  let rounded = 0;
  for (const theme of MANIFEST.themes) for (const [index, page] of theme.pages.entries()) {
    const original = fs.readFileSync(path.join(ROOT, page.img));
    const meta = mapping.assets[page.img];
    assert.equal(meta.sourceHash, sha256(original), page.img);
    assert.equal(meta.sourceHash, catalog.assets[page.img].hash);
    assert.equal(original.length, catalog.assets[page.img].bytes);
    assert.equal(createHash("md5").update(original).digest("hex"), catalog.assets[page.img].md5);
    assert.deepEqual(webpSize(original), { width: meta.sourceWidth, height: meta.sourceHeight });
    assert.equal(meta.path, "stories/" + theme.id + "/images/p" + String(index + 1).padStart(2, "0") + ".jpg");
    assert.equal(meta.themeId, theme.id);
    assert.equal(paths.has(meta.path), false);
    paths.add(meta.path);
    const jpeg = fs.readFileSync(path.join(CLIENT, meta.path));
    assert.equal(jpeg.length, meta.bytes);
    assert.equal(sha256(jpeg), meta.hash);
    assert.deepEqual(jpegSize(jpeg), { width: meta.width, height: meta.height });
    assert.ok(Number.isInteger(meta.width) && meta.width > 0 && meta.width <= meta.sourceWidth);
    assert.ok(Number.isInteger(meta.height) && meta.height > 0 && meta.height <= Math.min(600, meta.sourceHeight));
    assert.ok(Math.abs(meta.width - meta.sourceWidth * meta.height / meta.sourceHeight) <= 1, "缩略图仅允许缩放舍入，不裁剪");
    if (meta.width / meta.height !== meta.sourceWidth / meta.sourceHeight) rounded++;
  }
  assert.ok(rounded > 0, "真实资源包含缩放舍入样本，网格比例测试不能被等比例图片掩盖");
  assert.deepEqual(fs.readFileSync(path.join(CLIENT, "generated/puzzle-core.js")), fs.readFileSync(path.join(ROOT, "shared/puzzle-core.js")));
  assert.equal(runtime.load("./generated/puzzle-core").VERSION, Core.VERSION);
});

test("28 普通故事分包声明 88 页面，wrapper 真正注册 Page 且复用主包模板与样式", (t) => {
  const runtime = createRuntime(t);
  const app = JSON.parse(read("app.json"));
  const mapping = runtime.load("./generated/packaged-assets");
  assert.deepEqual(app.pages, MAIN_PAGES);
  assert.equal(app.subPackages.length, 28);
  assert.equal(app.lazyCodeLoading, "requiredComponents");
  const declared = [...app.pages];
  assert.deepEqual(Object.keys(mapping.packages), MANIFEST.themes.map((theme) => theme.id));
  for (const [index, pack] of app.subPackages.entries()) {
    const tid = MANIFEST.themes[index].id;
    assert.equal(pack.root, "stories/" + tid);
    assert.equal(pack.name, tid);
    assert.notEqual(pack.independent, true, "共享主包工厂要求普通分包");
    assert.deepEqual(pack.pages, KINDS.map((kind) => "pages/" + kind + "/index"));
    assert.deepEqual(plain(mapping.packages[tid]), { root: pack.root, pages: pack.pages });
    for (const kind of KINDS) {
      const route = pack.root + "/pages/" + kind + "/index";
      declared.push(route);
      for (const extension of [".js", ".json", ".wxml", ".wxss"]) assert.ok(fs.statSync(path.join(CLIENT, route + extension)).isFile());
      assert.match(read(route + ".js"), new RegExp("require\\(['\"]\\.\\./\\.\\./\\.\\./\\.\\./utils/" + kind + "-page['\"]\\)"));
      assert.equal(read(route + ".wxml").trim(), '<include src="../../../../pages/' + kind + '/index.wxml" />');
      assert.equal(read(route + ".wxss").trim(), '@import "../../../../pages/' + kind + '/index.wxss";');
      assert.deepEqual(JSON.parse(read(route + ".json")), JSON.parse(read("pages/" + kind + "/index.json")));
      const first = runtime.page(route);
      const second = runtime.page(route);
      assert.notEqual(first, second);
      assert.notEqual(first.data, second.data, "同入口依赖缓存不能共享工厂 data");
      const otherTid = MANIFEST.themes[(index + 1) % MANIFEST.themes.length].id;
      first.onLoad({ tid: otherTid, lv: "1", index: "0" });
      second.onLoad({ tid: "../../invalid", lv: "1", index: "0" });
      assert.equal(first._theme.id, tid, "分包入口固定主题，不接受跨主题 query");
      assert.equal(second._theme.id, tid);
      assert.equal(first._redirecting, false);
      assert.equal(second._redirecting, false);
      if (kind === "game") {
        assert.notEqual(first._effects, second._effects);
        first._effects.push({ sentinel: true });
        assert.equal(second._effects.length, 0);
      } else {
        first.onShow(); second.onShow();
        assert.notEqual(first.data[kind === "chapter" ? "nodes" : "pages"], second.data[kind === "chapter" ? "nodes" : "pages"]);
        const jobs = kind === "chapter" ? "_thumbJobs" : "_jobs";
        assert.notEqual(first[jobs], second[jobs]);
        if (kind === "reader") assert.notEqual(first._pins, second._pins);
      }
    }
  }
  assert.equal(declared.length, 88);
  assert.equal(new Set(declared).size, 88);
  assert.deepEqual(runtime.navigation, [], "分包 wrapper 自身不重定向，也不显式加载分包");
});

test("导航覆盖 28 主题与 88 声明页，非法 tid 安全 fallback 且损坏分包根被拒绝", (t) => {
  const runtime = createRuntime(t);
  const navigation = runtime.load("./utils/navigation");
  const mapping = runtime.load("./generated/packaged-assets");
  const app = JSON.parse(read("app.json"));
  const declared = new Set([...app.pages, ...app.subPackages.flatMap((pack) => pack.pages.map((page) => pack.root + "/" + page))]);
  assert.equal(declared.size, 88);
  for (const theme of MANIFEST.themes) for (const kind of KINDS) {
    const route = "stories/" + theme.id + "/pages/" + kind + "/index";
    assert.equal(navigation.route(kind, theme.id), route);
    assert.ok(declared.has(route));
    const params = { tid: "../../other", lv: 2, caption: "a&b=?中文", nil: null, absent: undefined };
    const url = navigation.url(kind, theme.id, params);
    assert.equal(url, "/" + route + "?tid=" + theme.id + "&lv=2&caption=" + encodeURIComponent(params.caption));
    assert.equal(new URL(url, "https://test.invalid").searchParams.get("tid"), theme.id);
  }
  for (const tid of [undefined, null, "", "不存在", "../../evil", "amberwood/../moonclock", "amberwood?tid=moonclock", { id: "amberwood" }]) {
    for (const kind of KINDS) {
      assert.equal(navigation.route(kind, tid), "stories/" + MANIFEST.themes[0].id + "/pages/" + kind + "/index");
      assert.equal(navigation.url(kind, tid), "/" + navigation.route(kind, tid) + "?tid=" + MANIFEST.themes[0].id);
    }
    for (const kind of KINDS) if (tid !== undefined) assert.throws(() => runtime.load("./utils/" + kind + "-page")(tid), /无效故事主题/);
  }
  assert.throws(() => navigation.route("not-a-page", MANIFEST.themes[0].id), /未知页面类型/);
  const tid = MANIFEST.themes[0].id;
  const pack = mapping.packages[tid];
  const root = pack.root;
  pack.root = "stories/../evil";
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

test("主包三个兼容入口 redirect 后生命周期短路，不读取图片或 Canvas", (t) => {
  const runtime = createRuntime(t);
  const resources = runtime.load("./utils/resources");
  const forbidden = [];
  for (const method of ["url", "cached", "ensure", "prefetch", "pin", "unpin", "aspect"]) {
    resources[method] = () => { forbidden.push(method); throw new Error("兼容入口不能调用 Resources." + method); };
  }
  for (const tid of [MANIFEST.themes[1].id, "../../evil", undefined]) for (const kind of KINDS) {
    const page = runtime.page("pages/" + kind + "/index");
    page.createSelectorQuery = () => { forbidden.push("Canvas"); throw new Error("兼容入口不能查询 Canvas"); };
    const before = plain(page.data);
    const options = { tid, lv: "2", index: "1" };
    page.onLoad(options);
    const expectedTid = MANIFEST.themes.some((theme) => theme.id === tid) ? tid : MANIFEST.themes[0].id;
    assert.deepEqual(runtime.navigation.at(-1), {
      method: "redirectTo", url: "/stories/" + expectedTid + "/pages/" + kind + "/index?tid=" + expectedTid + "&lv=2&index=1"
    });
    assert.equal(page._redirecting, true);
    assert.equal(page._theme, undefined);
    for (const lifecycle of ["onShow", "onReady", "onHide", "onResize", "onUnload"]) if (page[lifecycle]) page[lifecycle]({ size: { windowHeight: 844 } });
    assert.deepEqual(plain(page.data), before);
    assert.equal(page._canvas, undefined);
  }
  assert.deepEqual(forbidden, []);
  assert.deepEqual(runtime.imageReads, []);
  assert.deepEqual(runtime.storageCalls, [], "兼容跳转不能初始化进度或资源");
});

test("首页全部 28 cover 来自主包 assets/covers，点击通过 navigateTo 自动进入对应故事", (t) => {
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
    assert.equal(projected.cover.startsWith("/stories/"), false);
    assert.notEqual(projected.cover, content.src(theme.cover));
    assert.ok(jpegSize(fs.readFileSync(path.join(CLIENT, expected.slice(1)))).height <= 180);
    assert.equal(projected.done, 0); assert.equal(projected.percent, 0); assert.equal(projected.finished, false);
    home.onCoverLoad(tap("tid", theme.id));
    home.onThemeTap(tap("tid", theme.id));
    assert.deepEqual(runtime.navigation.at(-1), { method: "navigateTo", url: chapterUrl(theme.id) });
  }
  assert.deepEqual(ensureCalls, [], "首页封面不应偷偷 ensure 故事分包图");
  assert.deepEqual(runtime.imageReads, []);
});

test("章节与 reader 固定同主题、尊重 unlock/stars，阅读与缩略图只读当前分包且不改变进度", async (t) => {
  const runtime = createRuntime(t);
  const progress = runtime.load("./utils/progress");
  const mapping = runtime.load("./generated/packaged-assets");
  const resources = runtime.load("./utils/resources");
  const ensure = resources.ensure;
  const ensureCalls = [];
  let currentTid;
  resources.ensure = (asset) => {
    assert.equal(mapping.assets[asset].themeId, currentTid, "reader/thumbnail ensure 必须属于当前故事包");
    ensureCalls.push(asset);
    return ensure(asset);
  };
  for (const [index, theme] of MANIFEST.themes.entries()) {
    const tid = theme.id;
    currentTid = tid;
    progress.complete(tid, 1, 2);
    const before = clone(runtime.storage.get(PROGRESS_KEY));
    const writesBefore = runtime.storageCalls.filter((call) => call.method === "set").length;
    const chapter = runtime.page("stories/" + tid + "/pages/chapter/index");
    chapter.onLoad({ tid: MANIFEST.themes[(index + 1) % 28].id }); chapter.onShow();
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
    assert.deepEqual(runtime.navigation.at(-1), { method: "navigateTo", url: "/stories/" + tid + "/pages/game/index?tid=" + tid + "&lv=2" });
    chapter.onRead();
    assert.deepEqual(runtime.navigation.at(-1), { method: "navigateTo", url: "/stories/" + tid + "/pages/reader/index?tid=" + tid + "&index=1" });
    const reader = runtime.page("stories/" + tid + "/pages/reader/index");
    reader.onLoad({ tid: "../../evil", index: "1" }); reader.onShow();
    await flush();
    assert.equal(reader._theme.id, tid);
    assert.equal(reader.data.pageNumber, 2);
    assert.equal(reader.data.currentUnlocked, true, "解锁但无星级的第二页可阅读");
    assert.equal(reader.data.caption, theme.pages[1].caption || "");
    assert.ok(reader.data.pages.slice(2).every((page) => !page.unlocked && page.src === "" && page.caption === ""));
    for (const page of reader.data.pages.slice(0, 2)) {
      assert.equal(page.src, "/" + mapping.assets[page.asset].path);
      assert.ok(page.src.startsWith("/stories/" + tid + "/images/"));
    }
    const callsBeforeLocked = ensureCalls.length;
    reader.onPageChange({ detail: { current: 2 } });
    await flush();
    assert.equal(reader.data.currentUnlocked, false);
    assert.equal(reader.data.caption, "");
    assert.ok(ensureCalls.slice(callsBeforeLocked).every((asset) => asset === theme.pages[1].img), "附近仅允许已解锁第二页");
    const current = reader.data.current;
    reader.onPageChange({ detail: { current: 999 } });
    assert.equal(reader.data.current, current);
    reader.onPageChange({ detail: { current: 0 } });
    chapter.onThumbnailLoad(tap("index", "0"));
    await flush();
    assert.equal(chapter.data.nodes[0].thumb, "/" + mapping.assets[theme.pages[0].img].path);
    assert.deepEqual(plain(progress.theme(tid).stars), { 1: 2 });
    assert.deepEqual(runtime.storage.get(PROGRESS_KEY), before, "阅读、切页和缩略图不能写入进度或星级");
    assert.equal(runtime.storageCalls.filter((call) => call.method === "set").length, writesBefore, "阅读不能以写入相同值掩盖副作用");
    chapter.onUnload(); reader.onUnload();
  }
  assert.ok(ensureCalls.length >= 56);
  for (const asset of ensureCalls) {
    const meta = mapping.assets[asset];
    const theme = MANIFEST.themes.find((item) => item.id === meta.themeId);
    assert.ok(theme.pages.slice(0, 2).some((page) => page.img === asset), "第三页未解锁不得读图");
  }
});

test("game 与 reader 只对同故事 chapter 栈返回，异主题/无章节栈 redirect；chapter 回首页正确使用 reLaunch", (t) => {
  const runtime = createRuntime(t);
  for (const [index, theme] of MANIFEST.themes.entries()) {
    const tid = theme.id;
    for (const kind of ["game", "reader"]) {
      const route = "stories/" + tid + "/pages/" + kind + "/index";
      const page = runtime.page(route);
      page.onLoad({ tid: "../../evil" });
      runtime.setPages([{ route: "stories/" + tid + "/pages/chapter/index" }, page]);
      const back = () => kind === "game" ? page.onChooseChapter() : page.onBack();
      back(); assert.deepEqual(runtime.navigation.at(-1), { method: "navigateBack" });
      const other = MANIFEST.themes[(index + 1) % 28].id;
      for (const stack of [[{ route: "stories/" + other + "/pages/chapter/index" }, page], [{ route: "pages/home/index" }, page], [page]]) {
        runtime.setPages(stack); back();
        assert.deepEqual(runtime.navigation.at(-1), { method: "redirectTo", url: chapterUrl(tid) });
      }
    }
    const chapter = runtime.page("stories/" + tid + "/pages/chapter/index");
    chapter.onLoad();
    runtime.setPages([{ route: "pages/home/index" }, chapter]);
    chapter.onBack(); assert.deepEqual(runtime.navigation.at(-1), { method: "navigateBack" });
    for (const stack of [[chapter], [{ route: "stories/" + tid + "/pages/game/index" }, chapter]]) {
      runtime.setPages(stack); chapter.onBack();
      assert.deepEqual(runtime.navigation.at(-1), { method: "reLaunch", url: "/pages/home/index" });
    }
  }
});

test("game 真实 onLoad/onReady 读取当前包 JPEG，网格沿用原 WebP 比例而切片使用 JPEG 尺寸", async (t) => {
  const runtime = createRuntime(t);
  const mapping = runtime.load("./generated/packaged-assets");
  const progress = runtime.load("./utils/progress");
  const cases = MANIFEST.themes.map((theme) => ({ theme, lv: 1 }));
  const rounded = MANIFEST.themes.flatMap((theme) => theme.pages.map((page, index) => ({ theme, lv: index + 1, meta: mapping.assets[page.img] })))
    .find(({ meta }) => meta.width / meta.height !== meta.sourceWidth / meta.sourceHeight);
  assert.ok(rounded, "必须选真实存在的 JPEG 舍入案例");
  cases.push(rounded);
  for (const { theme, lv } of cases) {
    progress.complete(theme.id, theme.pages.length, 3);
    const game = runtime.page("stories/" + theme.id + "/pages/game/index");
    const drawing = canvasFor(game, runtime, theme.id);
    game.onLoad({ tid: "../../evil", lv: String(lv) });
    assert.equal(game._theme.id, theme.id);
    assert.equal(game._lv, lv);
    game.onReady();
    await flush(() => game._ready);
    assert.equal(game.data.loading, false);
    assert.equal(game._image.localPath, "/" + mapping.assets[theme.pages[lv - 1].img].path);
    const meta = mapping.assets[theme.pages[lv - 1].img];
    const aspect = meta.sourceWidth / meta.sourceHeight;
    assert.equal(game._aspect, aspect, "必须使用 Resources.aspect 原始比例，不能使用 JPEG 缩放舍入比例：" + theme.id + "/" + lv);
    const grid = Core.adaptiveGrid(game._page.c, game._page.r, drawing.wrap.width - 8, drawing.wrap.height - 8, aspect);
    const size = Core.fitSize(drawing.wrap.width - 8, drawing.wrap.height - 8, aspect);
    assert.deepEqual({ c: game._c, r: game._r }, grid);
    assert.equal(game._width, Math.floor(size.width)); assert.equal(game._height, Math.floor(size.height));
    assert.equal(game.data.gridLabel, grid.c + " × " + grid.r);
    assert.equal(Core.isSolved(game._slots), false);
    runtime.frame();
    const slices = drawing.calls.filter((call) => call.method === "drawImage");
    assert.equal(slices.length, game._slots.length);
    slices.forEach((call, position) => {
      const rect = Core.sliceRect(game._slots[position], grid.c, grid.r, meta.width, meta.height);
      const rc = Core.rcOf(position, grid.c);
      assert.equal(call.args[0], game._image);
      assert.deepEqual(call.args.slice(1), [rect.sx, rect.sy, rect.sw, rect.sh, rc.col * game._cellW, rc.row * game._cellH, game._cellW, game._cellH]);
    });
    game.onHide(); assert.equal(runtime.timers.size, 0);
    game.onShow(); assert.ok(runtime.timers.size > 0);
    game.onUnload(); assert.equal(runtime.timers.size, 0);
  }
  assert.equal(runtime.imageReads.length, cases.length, "packaged 预取不能另开 Canvas 读图");
});

test("packaged game 用共享 Core slots/score 触摸获胜，重玩与下一关留在同包，末关不能越界", async (t) => {
  const runtime = createRuntime(t);
  const progress = runtime.load("./utils/progress");
  for (const theme of MANIFEST.themes) {
    const tid = theme.id;
    const game = runtime.page("stories/" + tid + "/pages/game/index");
    canvasFor(game, runtime, tid);
    game.onLoad({ tid: "../../evil", lv: "999" });
    assert.equal(game.data.lv, 1, "固定入口仍不得深链跳过 unlock");
    game.onReady(); await flush(() => game._ready);
    for (const [factor, expectedStars] of [[3, 1], [2, 2], [1, 3]]) {
      assert.equal(finishThroughTouch(game, Math.ceil(game._slots.length * factor)), expectedStars);
      assert.equal(progress.theme(tid).stars[1], expectedStars);
      assert.equal(progress.theme(tid).unlocked, 2);
      assert.equal(game._runningSince, null);
      const readsBefore = runtime.imageReads.length;
      game.onReplay();
      assert.equal(game._theme.id, tid); assert.equal(game._lv, 1);
      assert.equal(game.data.moves, 0); assert.equal(game.data.completed, false);
      assert.equal(Core.isSolved(game._slots), false);
      assert.equal(runtime.imageReads.length, readsBefore, "重玩复用当前 JPEG");
    }
    finishThroughTouch(game, game._slots.length * 3);
    assert.equal(progress.theme(tid).stars[1], 3, "较低重玩得分不能降低最高星");
    game.onNext(); await flush(() => game._ready && game._lv === 2);
    assert.equal(game._theme.id, tid);
    assert.equal(game._page.img, theme.pages[1].img);
    assert.ok(game._image.localPath.startsWith("/stories/" + tid + "/images/"));
    assert.equal(game.data.moves, 0); assert.equal(game.data.completed, false);
    const token = game._loadToken;
    game.onNext(); assert.equal(game._loadToken, token, "未获胜不能下一关");
    game.onUnload();
    progress.complete(tid, theme.pages.length - 1, 2);
    const last = runtime.page("stories/" + tid + "/pages/game/index");
    canvasFor(last, runtime, tid);
    last.onLoad({ lv: String(theme.pages.length) }); last.onReady(); await flush(() => last._ready);
    finishThroughTouch(last, 1);
    assert.equal(last.data.hasNext, false);
    assert.equal(progress.theme(tid).unlocked, theme.pages.length + 1);
    const lastToken = last._loadToken;
    last.onNext(); assert.equal(last._loadToken, lastToken);
    last.onUnload();
  }
  assert.deepEqual(runtime.navigation, [], "重玩与下一关不跨故事导航");
});

test("packaged 进度仅写独立微信 sync map，冷启动、reset 不改 Web key 或资源哨兵", (t) => {
  const storage = new Map();
  const web = { themes: { [MANIFEST.themes[0].id]: { unlocked: 999, stars: { 1: 3 } } } };
  storage.set("puzzle_progress_v1", clone(web)); storage.set("puzzle_progress_v2", clone(web));
  storage.set(ASSET_KEY, { sentinel: "不得读取或修改" });
  const runtime = createRuntime(t, storage);
  const progress = runtime.load("./utils/progress");
  assert.deepEqual(plain(progress.load()), Core.defaultProgress());
  assert.deepEqual(runtime.storageCalls, [{ method: "get", key: PROGRESS_KEY }]);
  const tid = MANIFEST.themes[0].id;
  let expected = Core.defaultProgress();
  for (const star of [2, 1, 3]) {
    expected = Core.advanceProgress(expected, tid, 1, star);
    progress.complete(tid, 1, star);
    assert.deepEqual(storage.get(PROGRESS_KEY), expected);
  }
  assert.equal(progress.theme(tid).stars[1], 3);
  assert.equal(progress.theme(MANIFEST.themes[1].id).unlocked, 1);
  progress.setFx(false);
  const cold = createRuntime(t, storage);
  const restarted = cold.load("./utils/progress");
  assert.deepEqual(plain(restarted.load()), storage.get(PROGRESS_KEY));
  assert.equal(restarted.fxEnabled(), false);
  restarted.reset();
  assert.deepEqual(storage.get(PROGRESS_KEY), Core.defaultProgress());
  assert.deepEqual(storage.get(ASSET_KEY), { sentinel: "不得读取或修改" });
  assert.deepEqual(storage.get("puzzle_progress_v1"), web); assert.deepEqual(storage.get("puzzle_progress_v2"), web);
  assert.equal(storage.get("puzzle_wechat_fx_on"), "0");
});
