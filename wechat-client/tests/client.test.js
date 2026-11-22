"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHash } = require("node:crypto");
const http = require("node:http");
const ROOT = path.resolve(__dirname, "../..");
const CLIENT = path.join(ROOT, "wechat-client");
const Core = require(path.join(ROOT, "shared/puzzle-core.js"));
const { buildCatalog } = require(path.join(ROOT, "tools/sync-content.js"));
const Checker = require(path.join(ROOT, "tools/check-miniprogram.js"));
const CONFIG = { ...require(path.join(CLIENT, "config.js")), resourceMode: "local" };
const MANIFEST_BYTES = fs.readFileSync(path.join(ROOT, "manifest.json"));
const MANIFEST = JSON.parse(MANIFEST_BYTES);
const THEME = MANIFEST.themes[0];
const ASSETS = THEME.pages.slice(0, 3).map((page) => page.img);
const PROGRESS_KEY = "puzzle_wechat_progress_v1";
const ASSET_KEY = "puzzle_wechat_assets_v1";
const USER_PATH = "/memory/userfiles";
const clone = (value) => value === undefined ? undefined : structuredClone(value);
const plain = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function getBytes(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { agent: false }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ statusCode: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
      response.on("error", reject);
      response.on("aborted", () => reject(new Error("HTTP 响应提前中断")));
    });
    request.setTimeout(5000, () => request.destroy(new Error("资源服务请求超时")));
    request.on("error", reject);
  });
}

function imageSize(bytes) {
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const type = bytes.toString("ascii", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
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
  throw new Error("真实 WebP Buffer 缺少可识别尺寸");
}

function memoryState() {
  return { storage: new Map(), files: new Map(), directories: new Set([USER_PATH]), nextTemp: 0 };
}

function fakeTimers() {
  let now = 10000;
  let next = 1;
  const active = new Map();
  const history = [];
  function add(kind, callback, delay = 0) {
    const id = next++;
    active.set(id, { kind, callback, delay, due: now + delay });
    history.push({ operation: "创建", kind, id, delay });
    return id;
  }
  function clear(id) {
    history.push({ operation: "清理", id, kind: active.get(id)?.kind });
    active.delete(id);
  }
  return {
    active, history,
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } },
    setTimeout: (callback, delay) => add("timeout", callback, delay),
    clearTimeout: clear,
    setInterval: (callback, delay) => add("interval", callback, delay),
    clearInterval: clear,
    requestAnimationFrame: (callback) => add("raf", callback, 16),
    cancelAnimationFrame: clear,
    now: () => now,
    advance(milliseconds) {
      now += milliseconds;
      const due = Array.from(active).filter(([, timer]) => timer.kind !== "raf" && timer.due <= now);
      assert.ok(due.length < 100, "虚拟定时任务必须有界");
      for (const [id, timer] of due) {
        if (!active.has(id)) continue;
        if (timer.kind === "interval") timer.due = now + timer.delay;
        else active.delete(id);
        timer.callback();
      }
    },
    frame() {
      const due = Array.from(active).filter(([, timer]) => timer.kind === "raf");
      assert.ok(due.length < 10, "不能堆积无限 RAF");
      for (const [id, timer] of due) { active.delete(id); timer.callback(now); }
    }
  };
}

function createWx(state = memoryState(), options = {}) {
  const downloads = [];
  const fileCalls = [];
  const storageCalls = [];
  const navigation = [];
  const requests = new Set();
  const failures = [];
  const audioCalls = [];
  let offline = !!options.offline;
  let modalConfirm = false;
  function file(filePath) {
    if (!state.files.has(filePath)) throw new Error("ENOENT：" + filePath);
    return state.files.get(filePath);
  }
  function asynchronous(opts, callback) {
    queueMicrotask(() => {
      let result;
      try { result = callback(); }
      catch (error) { if (opts.fail) opts.fail(error); if (opts.complete) opts.complete(error); return; }
      if (opts.success) opts.success(result);
      if (opts.complete) opts.complete(result);
    });
  }
  const manager = {
    mkdirSync(directory, recursive) {
      fileCalls.push({ method: "mkdirSync", directory, recursive });
      if (state.directories.has(directory)) throw new Error("EEXIST");
      assert.ok(directory.startsWith(USER_PATH + "/"));
      assert.ok(recursive || state.directories.has(path.posix.dirname(directory)));
      state.directories.add(directory);
    },
    accessSync(filePath) {
      fileCalls.push({ method: "accessSync", filePath });
      if (!state.files.has(filePath) && !state.directories.has(filePath)) throw new Error("ENOENT");
    },
    statSync(filePath) {
      fileCalls.push({ method: "statSync", filePath });
      if (state.directories.has(filePath)) return { size: 0, isFile: () => false, isDirectory: () => true };
      const bytes = file(filePath);
      return { size: bytes.length, isFile: () => true, isDirectory: () => false };
    },
    getFileInfo(opts) {
      fileCalls.push({ method: "getFileInfo", filePath: opts.filePath, digestAlgorithm: opts.digestAlgorithm });
      assert.equal(opts.digestAlgorithm, "sha256", "必须执行真实 SHA-256 校验");
      asynchronous(opts, () => {
        const bytes = file(opts.filePath);
        return { size: bytes.length, digest: sha256(bytes) };
      });
    },
    copyFile(opts) {
      fileCalls.push({ method: "copyFile", srcPath: opts.srcPath, destPath: opts.destPath });
      asynchronous(opts, () => {
        assert.ok(opts.srcPath.startsWith("/memory/temp/"));
        assert.ok(opts.destPath.startsWith(USER_PATH + "/puzzle-assets/"));
        assert.ok(state.directories.has(path.posix.dirname(opts.destPath)));
        state.files.set(opts.destPath, Buffer.from(file(opts.srcPath)));
        return { errMsg: "copyFile:ok" };
      });
    },
    unlinkSync(filePath) {
      fileCalls.push({ method: "unlinkSync", filePath });
      file(filePath);
      state.files.delete(filePath);
    }
  };
  const wx = {
    env: { USER_DATA_PATH: USER_PATH },
    getFileSystemManager: () => manager,
    getStorageSync(key) { storageCalls.push({ method: "get", key }); return clone(state.storage.get(key)); },
    setStorageSync(key, value) { storageCalls.push({ method: "set", key }); state.storage.set(key, clone(value)); },
    removeStorageSync(key) { storageCalls.push({ method: "remove", key }); state.storage.delete(key); },
    downloadFile(opts) {
      const record = { url: opts.url };
      downloads.push(record);
      const task = (async () => {
        const address = new URL(opts.url);
        assert.equal(address.origin, CONFIG.resourceBase);
        assert.ok(ASSETS.includes(address.pathname.slice(1)), "测试只下载前三张真实图片，不扩展资源范围");
        if (offline) throw new Error("测试已断网");
        const result = await getBytes(opts.url);
        record.statusCode = result.statusCode;
        record.bytes = result.bytes.length;
        const tempFilePath = "/memory/temp/download-" + (++state.nextTemp) + ".webp";
        state.files.set(tempFilePath, result.bytes);
        record.tempFilePath = tempFilePath;
        if (opts.success) opts.success({ statusCode: result.statusCode, tempFilePath });
      })().catch((error) => {
        failures.push(error);
        if (opts.fail) opts.fail(error);
      });
      requests.add(task);
      task.finally(() => requests.delete(task));
      return { abort() { throw new Error("复杂资源取消不在本次模拟范围"); } };
    },
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
    navigateTo: (opts) => navigation.push({ method: "navigateTo", ...opts }),
    redirectTo: (opts) => navigation.push({ method: "redirectTo", ...opts }),
    reLaunch: (opts) => navigation.push({ method: "reLaunch", ...opts }),
    navigateBack: (opts = {}) => navigation.push({ method: "navigateBack", ...opts }),
    showModal(opts) { navigation.push({ method: "showModal", title: opts.title }); opts.success({ confirm: modalConfirm, cancel: !modalConfirm }); },
    createWebAudioContext() {
      const record = (method) => (...args) => audioCalls.push({ method, args });
      const parameter = () => ({ setValueAtTime: record("setValueAtTime"), exponentialRampToValueAtTime: record("exponentialRampToValueAtTime") });
      audioCalls.push({ method: "createWebAudioContext" });
      return {
        state: "suspended", currentTime: 0, destination: {},
        resume() { this.state = "running"; audioCalls.push({ method: "resume" }); return Promise.resolve(); },
        close() { audioCalls.push({ method: "close" }); return Promise.resolve(); },
        createOscillator() { return { frequency: parameter(), connect: record("oscillator.connect"), start: record("start"), stop: record("stop") }; },
        createGain() { return { gain: parameter(), connect: record("gain.connect") }; }
      };
    }
  };
  return {
    wx, state, downloads, fileCalls, storageCalls, navigation, requests, failures, audioCalls,
    offline(value) { offline = value; },
    confirmModal(value) { modalConfirm = value; }
  };
}

function createRuntime(mock, timers = fakeTimers()) {
  let modules = new Map();
  let captured = null;
  let stack = [];
  let seed = 246813579;
  const math = Object.create(Math);
  math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const context = vm.createContext({
    wx: mock.wx, console, Math: math, Date: timers.Date,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    Page(value) { assert.equal(captured, null, "每个页面文件只能调用一次 Page"); captured = value; },
    App() {}, getCurrentPages: () => stack
  });
  function load(request, parent = path.join(CLIENT, "app.js")) {
    assert.ok(request.startsWith("."), "客户端只能加载真实相对模块");
    const candidate = path.resolve(path.dirname(parent), request);
    const filename = [candidate, candidate + ".js", candidate + ".json", path.join(candidate, "index.js")].find((item) => fs.existsSync(item) && fs.statSync(item).isFile());
    assert.ok(filename && filename.startsWith(CLIENT + path.sep), "模块不得越出客户端");
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    const source = fs.readFileSync(filename, "utf8");
    if (filename.endsWith(".json")) module.exports = JSON.parse(source);
    else {
      const script = new vm.Script("(function(require,module,exports){\n" + source + "\n})", { filename });
      script.runInContext(context, { timeout: 1000 })((child) => load(child, filename), module, module.exports);
    }
    if (filename === path.join(CLIENT, "config.js")) module.exports.resourceMode = "local";
    return module.exports;
  }
  return {
    load, timers,
    page(name) {
      captured = null;
      // 入口必须重新求值，依赖仍共享缓存，确保每次执行真实 Page 注册。
      modules.delete(path.join(CLIENT, "pages", name, "index.js"));
      load("./pages/" + name + "/index");
      assert.ok(captured, "必须捕获真实 Page 对象");
      const instance = Object.assign({}, captured, { data: clone(captured.data) });
      instance.setData = (patch, callback) => {
        for (const [key, value] of Object.entries(patch)) {
          const segments = key.replace(/\[(\d+)\]/g, ".$1").split(".");
          let target = instance.data;
          for (const segment of segments.slice(0, -1)) target = target[segment];
          target[segments.at(-1)] = clone(value);
        }
        if (callback) callback();
      };
      return instance;
    },
    setPages(value) { stack = value; },
    destroy() {
      assert.equal(timers.active.size, 0, "销毁模块前必须清理所有虚拟 interval、timeout、RAF");
      modules.clear(); modules = null;
    }
  };
}

async function settle(mock, predicate = () => true) {
  for (let pass = 0; pass < 30; pass++) {
    await Promise.all(Array.from(mock.requests));
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    if (!mock.requests.size && predicate()) {
      assert.deepEqual(mock.failures.map((error) => error.message), [], "不能吞掉真实下载或校验错误");
      return;
    }
  }
  assert.fail("有界异步等待未达到页面就绪条件");
}

function canvasFor(page, mock, timers) {
  const calls = [];
  const context = {};
  for (const method of ["setTransform", "clearRect", "fillRect", "drawImage", "save", "restore", "translate", "scale", "strokeRect", "beginPath", "arc", "fill", "fillText", "rotate"]) {
    context[method] = (...args) => calls.push({ method, args });
  }
  const canvas = {
    getContext(type) { assert.equal(type, "2d"); return context; },
    requestAnimationFrame: timers.requestAnimationFrame,
    cancelAnimationFrame: timers.cancelAnimationFrame,
    createImage() {
      const image = {};
      Object.defineProperty(image, "src", {
        set(filePath) {
          assert.ok(filePath.startsWith(USER_PATH + "/puzzle-assets/"), "Canvas 必须使用下载并缓存后的真实图");
          assert.ok(mock.state.files.has(filePath));
          Object.assign(image, imageSize(mock.state.files.get(filePath)), { localPath: filePath });
          queueMicrotask(() => { if (image.onload) image.onload(); });
        }
      });
      return image;
    }
  };
  const wrap = { left: 10, top: 120, width: 360, height: 560 };
  page.createSelectorQuery = () => {
    let selected = "";
    let node = false;
    const query = {
      select(value) { selected = value; return query; },
      fields(value) { assert.deepEqual(plain(value), { node: true, size: true }); node = true; return query; },
      boundingClientRect() { return query; },
      exec(callback) {
        assert.ok(["#puzzle-canvas", "#board-wrap"].includes(selected));
        callback([node ? { node: canvas, width: 360, height: 560 } : selected === "#board-wrap" ? wrap : { left: 24, top: 132, width: page.data.boardWidth, height: page.data.boardHeight }]);
      }
    };
    return query;
  };
  return { canvas, context, calls, wrap };
}

function savedImages(state) {
  return Array.from(state.files).filter(([name]) => name.startsWith(USER_PATH + "/")).map(([name, bytes]) => [name, sha256(bytes)]).sort();
}

function touchAt(page, position, coordinate = "client") {
  const rc = Core.rcOf(position, page._c);
  const x = (rc.col + .5) * page._cellW;
  const y = (rc.row + .5) * page._cellH;
  return coordinate === "client" ? { identifier: 7, clientX: page._bounds.left + x, clientY: page._bounds.top + y } : { identifier: 7, x, y };
}

function drag(page, position, dCol, dRow, coordinate = "client") {
  const start = touchAt(page, position, coordinate);
  const end = { ...start };
  if (coordinate === "client") { end.clientX += dCol * page._cellW; end.clientY += dRow * page._cellH; }
  else { end.x += dCol * page._cellW; end.y += dRow * page._cellH; }
  page.onTouchStart({ touches: [start] });
  assert.ok(page._drag, "真实 touchstart 必须选中核心计算的连组");
  page.onTouchMove({ touches: [end] });
  assert.ok(Math.abs(page._drag.dx - dCol * page._cellW) < 1e-9, "坐标换算只允许浮点舍入误差");
  assert.ok(Math.abs(page._drag.dy - dRow * page._cellH) < 1e-9, "坐标换算只允许浮点舍入误差");
  page.onTouchEnd({ touches: [], changedTouches: [end] });
  assert.equal(page._drag, null);
}

function setupGame(t, mock = createWx()) {
  const runtime = createRuntime(mock);
  const game = runtime.page("game");
  const drawing = canvasFor(game, mock, runtime.timers);
  t.after(async () => {
    if (game._alive) game.onUnload();
    await settle(mock);
    assert.equal(runtime.timers.active.size, 0, "页面卸载不能遗留 interval、音效 timeout 或 RAF");
    runtime.destroy();
  });
  return { game, mock, runtime, drawing };
}

function nearSolved(page) {
  const slots = Array.from({ length: page._c * page._r }, (_, index) => index);
  [slots[0], slots[1]] = [slots[1], slots[0]];
  page._slots = slots;
  page._grouping = Core.computeGroups(slots, page._c, page._r);
  page._hint = null;
  page._snap = null;
  page._effects = [];
  assert.deepEqual(page._grouping.groups[page._grouping.groupId[0]], [0]);
  return slots;
}

function finishThroughTouch(page, moves) {
  const before = nearSolved(page);
  page._moves = moves - 1;
  page.setData({ moves: moves - 1 });
  const expected = Core.translateGroup(before, page._c, page._r, [0], 1, 0);
  assert.ok(Core.isSolved(expected.slots));
  drag(page, 0, 1, 0);
  assert.deepEqual(plain(page._slots), expected.slots);
  assert.equal(page.data.moves, moves);
  const stars = Core.starsFor(moves, before.length);
  assert.equal(page.data.completed, true);
  assert.equal(page.data.sheetOpen, true);
  assert.deepEqual(page.data.winStars, [1, 2, 3].map((id) => ({ id, on: id <= stars })));
  return stars;
}

test("已有资源服务立即返回与本地完全相同的 338 关 manifest", async () => {
  assert.equal(CONFIG.resourceBase, "http://127.0.0.1:8787");
  const response = await getBytes(CONFIG.resourceBase + "/manifest.json");
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"], /application\/json/);
  assert.deepEqual(response.bytes, MANIFEST_BYTES);
  assert.equal(MANIFEST.themes.length, 28);
  assert.equal(MANIFEST.themes.reduce((sum, theme) => sum + theme.pages.length, 0), 338);
});

test("Content 与 sync-content 来源投影逐字段对应，shared 核心字节一致，不读取 HTML fallback", () => {
  const mock = createWx();
  const runtime = createRuntime(mock);
  const content = runtime.load("./utils/content");
  const catalog = runtime.load("./generated/catalog");
  assert.equal(CONFIG.resourceMode, "local");
  assert.equal(runtime.load("./config").resourceMode, "local");
  assert.equal(require(path.join(CLIENT, "config.js")).resourceMode, "packaged", "测试专属覆盖不得污染真实配置或 Node require 缓存");
  const firstEntry = runtime.page("chapter");
  const freshEntry = runtime.page("chapter");
  assert.notEqual(firstEntry, freshEntry, "重读入口必须真实重新注册 Page");
  firstEntry.onLoad({ tid: THEME.id }); freshEntry.onLoad({ tid: THEME.id });
  assert.notEqual(firstEntry._thumbJobs, freshEntry._thumbJobs, "依赖缓存不能共享页面工厂状态");
  firstEntry.onUnload(); freshEntry.onUnload();
  assert.deepEqual(plain(catalog), buildCatalog());
  assert.equal(catalog.sourceHash, sha256(MANIFEST_BYTES));
  assert.equal(content.version, catalog.contentVersion);
  assert.equal(catalog.schemaVersion, 1);
  assert.equal(content.themes().length, 28);
  let total = 0;
  MANIFEST.themes.forEach((theme) => {
    const projected = {
      ...theme,
      pages: theme.pages.map((page, index) => ({ ...page, id: page.id || theme.id + "/" + String(index + 1).padStart(2, "0") }))
    };
    assert.deepEqual(plain(content.theme(theme.id)), projected);
    theme.pages.forEach((page, index) => {
      assert.deepEqual(plain(content.level(theme.id, index + 1)), projected.pages[index]);
      assert.ok(catalog.assets[page.img].bytes > 0);
      assert.match(catalog.assets[page.img].hash, /^[a-f0-9]{64}$/);
      total++;
    });
  });
  assert.equal(total, 338);
  assert.equal(content.theme("不存在").id, THEME.id);
  assert.equal(content.level(THEME.id, 0).id, catalog.themes[0].pages[0].id);
  assert.equal(content.level(THEME.id, 999).id, catalog.themes[0].pages.at(-1).id);
  const hashPayload = { schemaVersion: catalog.schemaVersion, themes: catalog.themes, assets: catalog.assets };
  assert.equal(catalog.contentVersion, sha256(JSON.stringify(hashPayload)).slice(0, 16));
  assert.deepEqual(fs.readFileSync(path.join(CLIENT, "generated/puzzle-core.js")), fs.readFileSync(path.join(ROOT, "shared/puzzle-core.js")));
  assert.equal(runtime.load("./generated/puzzle-core").VERSION, Core.VERSION);
  runtime.destroy();
});

test("Resources 真实 HTTP 下载三张 WebP、SHA-256、temp/copy、Promise 去重与断网冷重启", async () => {
  const state = memoryState();
  const mock = createWx(state);
  let runtime = createRuntime(mock);
  const resources = runtime.load("./utils/resources");
  const content = runtime.load("./utils/content");
  const catalog = runtime.load("./generated/catalog");
  assert.equal(resources.cached(ASSETS[0]), "");
  assert.equal(content.src(ASSETS[0]), resources.url(ASSETS[0]));
  assert.equal(resources.url(ASSETS[0]), CONFIG.resourceBase + "/" + ASSETS[0] + "?v=" + catalog.assets[ASSETS[0]].hash.slice(0, 16));
  const first = resources.ensure(ASSETS[0]);
  const duplicate = resources.ensure(ASSETS[0]);
  assert.equal(first, duplicate, "相同资源必须返回同一个进行中的 Promise");
  const local = await first;
  assert.equal(await duplicate, local);
  const others = await Promise.all(ASSETS.slice(1).map((asset) => resources.ensure(asset)));
  await settle(mock);
  assert.equal(mock.downloads.length, 3);
  const paths = [local, ...others];
  ASSETS.forEach((asset, index) => {
    const meta = catalog.assets[asset];
    const filePath = USER_PATH + "/puzzle-assets/" + meta.hash + ".webp";
    assert.equal(paths[index], filePath);
    assert.equal(resources.cached(asset), filePath);
    assert.equal(content.src(asset), filePath);
    assert.equal(state.files.get(filePath).length, meta.bytes);
    assert.equal(sha256(state.files.get(filePath)), meta.hash);
    const transfer = mock.downloads.find((record) => new URL(record.url).pathname === "/" + asset);
    assert.equal(transfer.statusCode, 200);
    assert.deepEqual(state.files.get(transfer.tempFilePath), state.files.get(filePath));
    assert.ok(imageSize(state.files.get(filePath)).width > 0);
    assert.equal(state.storage.get(ASSET_KEY)[meta.hash].path, filePath);
  });
  assert.equal(mock.fileCalls.filter((call) => call.method === "getFileInfo").length, 3);
  assert.equal(mock.fileCalls.filter((call) => call.method === "copyFile").length, 3);
  assert.ok(mock.fileCalls.some((call) => call.method === "statSync"));
  assert.ok(mock.storageCalls.some((call) => call.method === "set" && call.key === ASSET_KEY));
  await resources.ensure(ASSETS[0]);
  assert.equal(mock.downloads.length, 3, "热缓存不能二次下载");
  const imagesBefore = savedImages(state);
  runtime.destroy(); runtime = null;
  const restartedMock = createWx(state, { offline: true });
  const restarted = createRuntime(restartedMock);
  const cold = restarted.load("./utils/resources");
  for (let index = 0; index < ASSETS.length; index++) {
    assert.equal(cold.cached(ASSETS[index]), paths[index]);
    assert.equal(await cold.ensure(ASSETS[index]), paths[index]);
  }
  assert.equal(restartedMock.downloads.length, 0, "销毁并重建模块后，断网 ensure 不能触发 downloadFile");
  assert.ok(restartedMock.fileCalls.some((call) => call.method === "mkdirSync"));
  assert.ok(restartedMock.fileCalls.some((call) => call.method === "accessSync"));
  assert.deepEqual(savedImages(state), imagesBefore);
  restarted.destroy();
});

test("Resources 同长度但摘要不符的真实下载 Buffer 必须拒绝，不能复制进缓存", async () => {
  const mock = createWx();
  const runtime = createRuntime(mock);
  const resources = runtime.load("./utils/resources");
  const manager = mock.wx.getFileSystemManager();
  const getInfo = manager.getFileInfo.bind(manager);
  manager.getFileInfo = (opts) => {
    const bytes = mock.state.files.get(opts.filePath);
    bytes[bytes.length - 1] ^= 1;
    getInfo(opts);
  };
  await assert.rejects(resources.ensure(ASSETS[0]), /内容清单不一致/);
  await settle(mock);
  assert.equal(mock.downloads.length, 1);
  assert.equal(mock.fileCalls.filter((call) => call.method === "getFileInfo").length, 1);
  assert.equal(mock.fileCalls.filter((call) => call.method === "copyFile").length, 0);
  assert.equal(resources.cached(ASSETS[0]), "");
  assert.deepEqual(savedImages(mock.state), []);
  assert.equal(mock.storageCalls.filter((call) => call.method === "set" && call.key === ASSET_KEY).length, 0);
  runtime.destroy();
});

test("Resources 缓存命中依赖真实 stat，并可由现存完整文件重建内存索引", async () => {
  const mock = createWx();
  const runtime = createRuntime(mock);
  const catalog = runtime.load("./generated/catalog");
  const resources = runtime.load("./utils/resources");
  const local = await resources.ensure(ASSETS[0]);
  await settle(mock);
  runtime.destroy();
  const original = Buffer.from(mock.state.files.get(local));
  mock.state.storage.delete(ASSET_KEY);
  const restartedMock = createWx(mock.state, { offline: true });
  const restarted = createRuntime(restartedMock);
  const cold = restarted.load("./utils/resources");
  assert.equal(cold.cached(ASSETS[0]), local);
  assert.equal(await cold.ensure(ASSETS[0]), local);
  assert.equal(restartedMock.downloads.length, 0);
  assert.equal(mock.state.storage.get(ASSET_KEY)[catalog.assets[ASSETS[0]].hash].bytes, original.length);
  mock.state.files.set(local, original.subarray(0, original.length - 1));
  assert.equal(cold.cached(ASSETS[0]), "", "长度不完整不能被 stat 当作缓存命中");
  mock.state.files.set(local, original);
  restarted.destroy();
});

test("Resources pin 防止在用图被驱逐，unpin 后按容量淘汰并调用真实内存 unlink", async () => {
  const mock = createWx();
  const runtime = createRuntime(mock);
  const resources = runtime.load("./utils/resources");
  const catalog = runtime.load("./generated/catalog");
  const config = runtime.load("./config");
  const capacity = Math.max(...ASSETS.map((asset) => catalog.assets[asset].bytes));
  assert.ok(catalog.assets[ASSETS[0]].bytes + catalog.assets[ASSETS[1]].bytes > capacity);
  config.cacheLimitBytes = capacity;
  const first = await resources.ensure(ASSETS[0]);
  resources.pin(ASSETS[0]);
  await assert.rejects(resources.ensure(ASSETS[1]), /缓存空间不足/);
  assert.equal(resources.cached(ASSETS[0]), first);
  assert.ok(mock.state.files.has(first));
  assert.equal(resources.cached(ASSETS[1]), "");
  // 本项不测试复杂错误重试；第二张拒绝后直接下载第三张，校验解除 pin 的驱逐语义。
  resources.unpin(ASSETS[0]);
  const third = await resources.ensure(ASSETS[2]);
  await settle(mock);
  assert.equal(resources.cached(ASSETS[0]), "");
  assert.equal(resources.cached(ASSETS[2]), third);
  assert.ok(mock.fileCalls.some((call) => call.method === "unlinkSync" && call.filePath === first));
  assert.equal(mock.state.files.has(first), false);
  const index = mock.state.storage.get(ASSET_KEY);
  assert.ok(Object.values(index).reduce((sum, entry) => sum + entry.bytes, 0) <= capacity);
  runtime.destroy();
});

test("Resources 当前 ensure 提升排队预取优先级，不能被更早的预取抢先", async () => {
  const mock = createWx();
  const runtime = createRuntime(mock);
  const resources = runtime.load("./utils/resources");
  runtime.load("./config").downloadConcurrency = 1;
  const first = resources.ensure(ASSETS[0]);
  resources.prefetch(ASSETS.slice(1));
  const current = resources.ensure(ASSETS[2]);
  assert.equal(resources.ensure(ASSETS[2]), current, "提升优先级不能破坏进行中 Promise 去重");
  await Promise.all([first, current]);
  await settle(mock);
  assert.deepEqual(mock.downloads.map((record) => new URL(record.url).pathname.slice(1)), [ASSETS[0], ASSETS[2], ASSETS[1]]);
  assert.equal(mock.downloads.length, 3);
  runtime.destroy();
});

test("Resources 并发复制必须计入预留容量，不能两个下载同时突破缓存上限", async () => {
  const mock = createWx();
  const runtime = createRuntime(mock);
  const resources = runtime.load("./utils/resources");
  const catalog = runtime.load("./generated/catalog");
  const config = runtime.load("./config");
  const capacity = Math.max(catalog.assets[ASSETS[0]].bytes, catalog.assets[ASSETS[1]].bytes);
  config.cacheLimitBytes = capacity;
  config.downloadConcurrency = 2;
  const manager = mock.wx.getFileSystemManager();
  const copy = manager.copyFile.bind(manager);
  const held = [];
  manager.copyFile = (opts) => held.push(opts);
  const completed = Promise.allSettled(ASSETS.slice(0, 2).map((asset) => resources.ensure(asset)));
  await settle(mock);
  assert.ok(held.length > 0, "必须执行真实 getFileInfo 后到达 copy 阶段");
  const heldCount = held.length;
  manager.copyFile = copy;
  held.forEach(copy);
  const outcomes = await completed;
  assert.equal(heldCount, 1, "异步 copy 尚未提交时，另一下载不能占用已预留容量");
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
  const rejected = outcomes.find((outcome) => outcome.status === "rejected");
  assert.match(rejected.reason.message, /缓存空间不足/);
  await settle(mock);
  const bytes = Array.from(mock.state.files).filter(([name]) => name.startsWith(USER_PATH + "/")).reduce((sum, [, buffer]) => sum + buffer.length, 0);
  assert.ok(bytes <= capacity, "实际 userfiles Buffer 总量不得超过缓存上限");
  runtime.destroy();
});

test("Progress 只读微信 v1 key，不迁移 Web；最高星、末页+1、冷启动与 reset 不删图片", () => {
  const state = memoryState();
  const web = { themes: { [THEME.id]: { unlocked: 999, stars: { 1: 3 } } } };
  for (const key of ["puzzle_progress_v1", "puzzle_progress_v2"]) state.storage.set(key, clone(web));
  state.files.set(USER_PATH + "/puzzle-assets/" + "a".repeat(64) + ".webp", Buffer.from("内存缓存图片哨兵"));
  state.storage.set(ASSET_KEY, { sentinel: { bytes: 12 } });
  const mock = createWx(state);
  const runtime = createRuntime(mock);
  const progress = runtime.load("./utils/progress");
  assert.deepEqual(plain(progress.load()), Core.defaultProgress());
  assert.deepEqual(plain(progress.theme(THEME.id)), { unlocked: 1, stars: {} });
  assert.deepEqual(mock.storageCalls.filter((call) => call.method === "get").map((call) => call.key), [PROGRESS_KEY]);
  const previous = plain(progress.load());
  progress.complete(THEME.id, 1, 2);
  progress.complete(THEME.id, 1, 1);
  assert.equal(progress.theme(THEME.id).stars[1], 2);
  progress.complete(THEME.id, 1, 3);
  assert.equal(progress.theme(THEME.id).stars[1], 3);
  assert.equal(progress.theme(THEME.id).unlocked, 2);
  assert.deepEqual(previous, { themes: { [THEME.id]: { unlocked: 1, stars: {} } } }, "核心推进不得修改先前进度快照");
  progress.complete(THEME.id, THEME.pages.length, 2);
  assert.equal(progress.theme(THEME.id).unlocked, THEME.pages.length + 1);
  assert.equal(progress.theme(MANIFEST.themes[1].id).unlocked, 1);
  assert.equal(progress.fxEnabled(), true);
  progress.setFx(false);
  assert.equal(progress.fxEnabled(), false);
  assert.equal(state.storage.get("puzzle_wechat_fx_on"), "0");
  const persisted = clone(state.storage.get(PROGRESS_KEY));
  runtime.destroy();
  const coldMock = createWx(state);
  const cold = createRuntime(coldMock);
  const coldProgress = cold.load("./utils/progress");
  assert.deepEqual(plain(coldProgress.load()), persisted);
  const imagesBefore = savedImages(state);
  const indexBefore = clone(state.storage.get(ASSET_KEY));
  coldProgress.reset();
  assert.deepEqual(state.storage.get(PROGRESS_KEY), Core.defaultProgress());
  assert.deepEqual(savedImages(state), imagesBefore);
  assert.deepEqual(state.storage.get(ASSET_KEY), indexBefore);
  assert.equal(coldProgress.fxEnabled(), false);
  assert.deepEqual(state.storage.get("puzzle_progress_v1"), web);
  assert.deepEqual(state.storage.get("puzzle_progress_v2"), web);
  assert.equal(coldMock.fileCalls.length, 0);
  cold.destroy();
});

test("Game 真实 Page 生命周期下载图片、适配网格、源切片与单指拖拽逐项对照 Core", async (t) => {
  const { game, mock, runtime, drawing } = setupGame(t);
  game.onLoad({ tid: THEME.id, lv: "99" });
  assert.equal(game.data.lv, 1, "深链不得进入未解锁关卡");
  game.onReady();
  await settle(mock, () => game._ready);
  assert.equal(mock.downloads.length, 3, "当前图与两个预取图都走真实 downloadFile");
  assert.equal(game.data.loading, false);
  const grid = Core.adaptiveGrid(THEME.pages[0].c, THEME.pages[0].r, drawing.wrap.width - 8, drawing.wrap.height - 8, game._image.width / game._image.height);
  const size = Core.fitSize(drawing.wrap.width - 8, drawing.wrap.height - 8, game._image.width / game._image.height);
  assert.deepEqual({ c: game._c, r: game._r }, grid);
  assert.equal(game._width, Math.floor(size.width));
  assert.equal(game._height, Math.floor(size.height));
  assert.equal(game.data.gridLabel, grid.c + " × " + grid.r);
  assert.equal(Core.isSolved(game._slots), false);
  assert.deepEqual(plain(game._grouping), Core.computeGroups(game._slots, grid.c, grid.r));
  assert.ok(drawing.calls.some((call) => call.method === "setTransform"));
  drawing.calls.length = 0;
  runtime.timers.frame();
  const slices = drawing.calls.filter((call) => call.method === "drawImage");
  assert.equal(slices.length, game._slots.length);
  slices.forEach((call, position) => {
    const rect = Core.sliceRect(game._slots[position], grid.c, grid.r, game._image.width, game._image.height);
    const rc = Core.rcOf(position, grid.c);
    assert.equal(call.args[0], game._image);
    assert.deepEqual(call.args.slice(1), [rect.sx, rect.sy, rect.sw, rect.sh, rc.col * game._cellW, rc.row * game._cellH, game._cellW, game._cellH]);
  });
  const beforeHint = plain(game._slots);
  const movesBeforeHint = game.data.moves;
  game.onHint();
  assert.deepEqual(plain(game._slots), beforeHint);
  assert.deepEqual(plain(game._hint.positions), Core.hintPositions(beforeHint));
  assert.equal(game.data.moves, movesBeforeHint);
  const running = game._runningSince;
  const elapsed = game._elapsedNow();
  game.onPeekStart();
  runtime.timers.advance(2500);
  assert.equal(game._runningSince, running, "按住原图不能暂停计时");
  assert.equal(game._elapsedNow(), elapsed + 2500);
  assert.equal(game.data.clock, "0:02");
  drawing.calls.length = 0;
  runtime.timers.frame();
  const full = drawing.calls.find((call) => call.method === "drawImage");
  assert.deepEqual(full.args.slice(1), [0, 0, game._image.width, game._image.height, 0, 0, game._width, game._height]);
  game.onPeekEnd();
  assert.deepEqual(plain(game._slots), beforeHint);
  let translation;
  for (const group of game._grouping.groups) {
    for (const [dCol, dRow] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const result = Core.translateGroup(game._slots, grid.c, grid.r, group, dCol, dRow);
      if (result && !Core.isSolved(result.slots)) { translation = { group, dCol, dRow, result }; break; }
    }
    if (translation) break;
  }
  assert.ok(translation, "洗牌盘应存在合法连组移动");
  const comboBefore = game._combo;
  drag(game, translation.group[0], translation.dCol, translation.dRow);
  assert.deepEqual(plain(game._slots), plain(translation.result.slots));
  assert.deepEqual(plain(game._grouping), Core.computeGroups(translation.result.slots, grid.c, grid.r));
  assert.equal(game.data.moves, movesBeforeHint + 1);
  assert.equal(game._combo, translation.result.after > translation.result.before ? comboBefore + 1 : 0);
  assert.ok(runtime.timers.history.some((entry) => entry.kind === "interval" && entry.delay === 1000));
  assert.ok(runtime.timers.history.some((entry) => entry.kind === "raf"));
});

test("Game 当前图片接入真实 Resources.pin，页面卸载解除保护", async (t) => {
  const { game, mock, runtime } = setupGame(t);
  const resources = runtime.load("./utils/resources");
  const pinCalls = [];
  for (const method of ["pin", "unpin"]) {
    const original = resources[method];
    resources[method] = (asset) => { pinCalls.push({ method, asset }); return original(asset); };
  }
  game.onLoad({ tid: THEME.id, lv: "1" });
  game.onReady();
  await settle(mock, () => game._ready);
  assert.ok(pinCalls.some((call) => call.method === "pin" && call.asset === ASSETS[0]), "当前游戏图必须接入真实 Resources.pin");
  game.onUnload();
  assert.ok(pinCalls.some((call) => call.method === "unpin" && call.asset === ASSETS[0]), "页面卸载必须解除当前图片 pin");
});

test("Game 经触摸完成后的计分、重玩、下一页、末页与两种返回路径", async (t) => {
  const { game, mock, runtime } = setupGame(t);
  game.onLoad({ tid: THEME.id, lv: "1" });
  game.onReady();
  await settle(mock, () => game._ready);
  const progress = runtime.load("./utils/progress");
  for (const [factor, expectedStars] of [[3, 1], [2, 2], [1, 3]]) {
    const moves = Math.ceil(game._slots.length * factor);
    assert.equal(finishThroughTouch(game, moves), expectedStars);
    assert.equal(progress.theme(THEME.id).stars[1], expectedStars);
    assert.equal(progress.theme(THEME.id).unlocked, 2);
    assert.equal(game._runningSince, null);
    game.onCollapseSheet(); assert.equal(game.data.sheetOpen, false);
    game.onOpenSheet(); assert.equal(game.data.sheetOpen, true);
    if (expectedStars !== 3) {
      game.onReplay();
      assert.equal(game.data.completed, false);
      assert.equal(game.data.moves, 0);
      assert.equal(game._elapsedNow(), 0);
      assert.equal(Core.isSolved(game._slots), false);
      assert.notEqual(game._runningSince, null);
    }
  }
  // 下一页会继续预取第四页；用真实仓库 Buffer 提供完整内存缓存，HTTP 仍仅下载前三图。
  const fourth = THEME.pages[3].img;
  const fourthMeta = runtime.load("./generated/catalog").assets[fourth];
  const fourthBytes = fs.readFileSync(path.join(ROOT, fourth));
  assert.equal(fourthBytes.length, fourthMeta.bytes);
  assert.equal(sha256(fourthBytes), fourthMeta.hash);
  mock.state.files.set(USER_PATH + "/puzzle-assets/" + fourthMeta.hash + ".webp", fourthBytes);
  game.onNext();
  await settle(mock, () => game._ready && game.data.lv === 2);
  assert.equal(game._page.img, ASSETS[1]);
  assert.equal(game.data.completed, false);
  assert.equal(game.data.moves, 0);
  assert.equal(mock.downloads.length, 3, "下一页必须复用先前预取缓存");
  assert.deepEqual(plain(progress.theme(THEME.id).stars), { 1: 3 });
  const current = game._lv;
  game.onNext(); assert.equal(game._lv, current, "未完成不能下一页");
  runtime.setPages([{ route: "pages/chapter/index", options: { tid: THEME.id } }, { route: "pages/game/index" }]);
  game.onChooseChapter();
  assert.deepEqual(mock.navigation.at(-1), { method: "navigateBack" });
  runtime.setPages([{ route: "pages/chapter/index", options: { tid: MANIFEST.themes[1].id } }, { route: "pages/game/index" }]);
  game.onChooseChapter();
  assert.deepEqual(mock.navigation.at(-1), { method: "redirectTo", url: "/pages/chapter/index?tid=" + encodeURIComponent(THEME.id) });
  runtime.setPages([{ route: "pages/home/index" }, { route: "pages/game/index" }]);
  game.onChooseChapter();
  assert.deepEqual(mock.navigation.at(-1), { method: "redirectTo", url: "/pages/chapter/index?tid=" + encodeURIComponent(THEME.id) });
  // 复用已加载画布，仅设置末页边界，不额外下载第四张及之后的图。
  game._lv = THEME.pages.length;
  finishThroughTouch(game, 1);
  assert.equal(game.data.hasNext, false);
  assert.equal(progress.theme(THEME.id).unlocked, THEME.pages.length + 1);
  const token = game._loadToken;
  game.onNext();
  assert.equal(game._loadToken, token, "末页不能越界加载");
});

test("Home 展示 28 主题、章节 locks 与阅读解锁投影；阅读不改变星级", async () => {
  const mock = createWx();
  const runtime = createRuntime(mock);
  const progress = runtime.load("./utils/progress");
  const home = runtime.page("home");
  const chapter = runtime.page("chapter");
  const reader = runtime.page("reader");
  home.onLoad(); home.onShow();
  assert.equal(home.data.themes.length, 28);
  assert.deepEqual(home.data.themes.map((theme) => theme.id), MANIFEST.themes.map((theme) => theme.id));
  assert.equal(home.data.themes.reduce((sum, theme) => sum + theme.total, 0), 338);
  assert.ok(home.data.themes.every((theme) => theme.done === 0 && theme.percent === 0 && !theme.finished));
  home.onThemeTap({ currentTarget: { dataset: { tid: THEME.id } } });
  assert.deepEqual(mock.navigation.at(-1), { method: "navigateTo", url: "/pages/chapter/index?tid=" + encodeURIComponent(THEME.id) });
  chapter.onLoad({ tid: THEME.id }); chapter.onShow();
  assert.equal(chapter.data.total, THEME.pages.length);
  assert.equal(chapter.data.nodes[0].state, "current");
  assert.ok(chapter.data.nodes.slice(1).every((node) => node.state === "locked" && !node.unlocked && node.thumb === ""));
  const navigationBefore = mock.navigation.length;
  for (const lv of [0, "坏参数", 1.5, 2, THEME.pages.length + 1]) chapter.onLevelTap({ currentTarget: { dataset: { lv } } });
  assert.equal(mock.navigation.length, navigationBefore);
  chapter.onLevelTap({ currentTarget: { dataset: { lv: "1" } } });
  assert.equal(mock.navigation.at(-1).url, "/pages/game/index?tid=" + encodeURIComponent(THEME.id) + "&lv=1");
  progress.complete(THEME.id, 1, 2);
  chapter.onShow(); home.onShow();
  assert.equal(chapter.data.nodes[0].state, "done");
  assert.equal(chapter.data.nodes[0].starsText.length, 2);
  assert.equal(chapter.data.nodes[1].state, "current");
  assert.equal(chapter.data.nodes[1].done, false);
  assert.equal(home.data.themes[0].done, 1);
  chapter.onRead();
  assert.equal(mock.navigation.at(-1).url, "/pages/reader/index?tid=" + encodeURIComponent(THEME.id) + "&index=1");
  const starsBefore = plain(progress.theme(THEME.id).stars);
  const progressBefore = clone(mock.state.storage.get(PROGRESS_KEY));
  reader.onLoad({ tid: THEME.id, index: "1" }); reader.onShow();
  await settle(mock, () => reader.data.pages.slice(0, 2).every((page) => page.src.startsWith(USER_PATH)));
  assert.equal(mock.downloads.length, 2);
  assert.equal(reader.data.pageNumber, 2);
  assert.equal(reader.data.currentUnlocked, true, "解锁但没有星级的下一页即可阅读");
  assert.equal(reader.data.caption, THEME.pages[1].caption || "");
  assert.ok(reader.data.pages[1].src.startsWith(USER_PATH));
  assert.ok(reader.data.pages.slice(2).every((page) => !page.unlocked && page.src === "" && page.caption === ""));
  reader.onPageChange({ detail: { current: 2 } });
  assert.equal(reader.data.currentUnlocked, false);
  assert.equal(reader.data.caption, "");
  const readCurrent = reader.data.current;
  reader.onPageChange({ detail: { current: 999 } });
  assert.equal(reader.data.current, readCurrent);
  reader.onPageChange({ detail: { current: 0 } });
  await settle(mock);
  assert.deepEqual(plain(progress.theme(THEME.id).stars), starsBefore);
  assert.deepEqual(mock.state.storage.get(PROGRESS_KEY), progressBefore);
  assert.equal(mock.downloads.length, 2, "未解锁第三页不得触发下载");
  home.onCoverLoad({ currentTarget: { dataset: { tid: THEME.id } } });
  chapter.onThumbnailLoad({ currentTarget: { dataset: { index: "0" } } });
  await settle(mock);
  assert.ok(home.data.themes[0].cover.startsWith(USER_PATH));
  assert.ok(chapter.data.nodes[0].thumb.startsWith(USER_PATH));
  assert.equal(mock.downloads.length, 2);
  runtime.setPages([{ route: "pages/home/index" }, { route: "pages/chapter/index" }]);
  chapter.onBack(); assert.deepEqual(mock.navigation.at(-1), { method: "navigateBack" });
  runtime.setPages([{ route: "pages/chapter/index", options: { tid: THEME.id } }, { route: "pages/reader/index" }]);
  reader.onBack(); assert.deepEqual(mock.navigation.at(-1), { method: "navigateBack" });
  runtime.setPages([{ route: "pages/chapter/index", options: { tid: MANIFEST.themes[1].id } }, { route: "pages/reader/index" }]);
  reader.onBack(); assert.deepEqual(mock.navigation.at(-1), { method: "redirectTo", url: "/pages/chapter/index?tid=" + encodeURIComponent(THEME.id) });
  runtime.setPages([{ route: "pages/home/index" }, { route: "pages/reader/index" }]);
  reader.onBack(); assert.deepEqual(mock.navigation.at(-1), { method: "redirectTo", url: "/pages/chapter/index?tid=" + encodeURIComponent(THEME.id) });
  runtime.setPages([{ route: "pages/chapter/index" }]);
  chapter.onBack(); assert.deepEqual(mock.navigation.at(-1), { method: "reLaunch", url: "/pages/home/index" });
  runtime.setPages([{ route: "pages/reader/index" }]);
  reader.onBack(); assert.deepEqual(mock.navigation.at(-1), { method: "redirectTo", url: "/pages/chapter/index?tid=" + encodeURIComponent(THEME.id) });
  const imagesBefore = savedImages(mock.state);
  mock.confirmModal(false); home.onReset();
  assert.equal(progress.theme(THEME.id).stars[1], 2);
  progress.setFx(false);
  mock.confirmModal(true); home.onReset();
  assert.deepEqual(mock.state.storage.get(PROGRESS_KEY), Core.defaultProgress());
  assert.ok(home.data.themes.every((theme) => theme.done === 0));
  assert.deepEqual(savedImages(mock.state), imagesBefore);
  assert.equal(progress.fxEnabled(), false);
  home.onUnload(); chapter.onUnload(); reader.onUnload();
  runtime.destroy();
});

test("Sound 音频解锁、静音与 dispose 的 timeout 清理完全使用内存和虚拟计时器", () => {
  const mock = createWx();
  const runtime = createRuntime(mock);
  const sound = runtime.load("./utils/sound");
  sound.unlock(); sound.pickup(); sound.drop(); sound.merge(2); sound.win();
  assert.equal(mock.audioCalls.filter((call) => call.method === "createWebAudioContext").length, 1);
  assert.ok(mock.audioCalls.some((call) => call.method === "resume"));
  assert.ok(mock.audioCalls.some((call) => call.method === "start"));
  assert.equal(runtime.timers.active.size, 6);
  runtime.timers.advance(70);
  sound.setMuted(true);
  const starts = mock.audioCalls.filter((call) => call.method === "start").length;
  sound.pickup(); runtime.timers.advance(500);
  assert.equal(sound.isMuted(), true);
  assert.equal(mock.audioCalls.filter((call) => call.method === "start").length, starts);
  sound.setMuted(false); sound.win();
  assert.ok(runtime.timers.active.size > 0);
  sound.dispose();
  assert.equal(runtime.timers.active.size, 0);
  assert.equal(mock.audioCalls.filter((call) => call.method === "close").length, 1);
  runtime.destroy();
});

test("静态检查真实四页四文件、WXML handlers、引用与项目配置；测试明确不打包", () => {
  const result = Checker.checkProject(CLIENT);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.pages, ["pages/home/index", "pages/chapter/index", "pages/game/index", "pages/reader/index"]);
  assert.deepEqual(result.mainPages, result.pages, "checker.pages 保持四个主包页面兼容旧接口");
  assert.equal(result.allPages.length, 88);
  assert.equal(new Set(result.allPages).size, 88);
  assert.equal(result.subpackages.length, 28);
  assert.ok(result.packageBytes > 0 && result.packageBytes <= Checker.MAIN_PACKAGE_LIMIT);
  assert.ok(result.packagedFiles.every((file) => !file.startsWith("tests/")));
  assert.equal(result.packageBytes, result.packagedFiles.reduce((sum, file) => sum + fs.statSync(path.join(CLIENT, file)).size, 0));
  const config = JSON.parse(fs.readFileSync(path.join(CLIENT, "project.config.json")));
  assert.ok(config.packOptions.ignore.some((rule) => rule.type === "folder" && rule.value === "tests"));
  for (const page of result.pages) for (const extension of [".js", ".json", ".wxml", ".wxss"]) assert.ok(fs.statSync(path.join(CLIENT, page + extension)).isFile());
  const app = JSON.parse(fs.readFileSync(path.join(CLIENT, "app.json")));
  assert.equal(app.lazyCodeLoading, "requiredComponents");
  assert.equal(config.compileType, "miniprogram");
  assert.equal(path.resolve(CLIENT, config.miniprogramRoot), CLIENT);
  const gameMarkup = fs.readFileSync(path.join(CLIENT, "pages/game/index.wxml"), "utf8");
  assert.match(gameMarkup, /<canvas\b[^>]*\btype="2d"/);
  assert.match(gameMarkup, /id="board-wrap"/);
  const styles = fs.readFileSync(path.join(CLIENT, "pages/game/index.wxss"), "utf8");
  assert.match(styles, /\.board-wrap\s*\{[^}]*min-height:\s*0/);
  assert.match(styles, /\.board-wrap\s*\{[^}]*padding:\s*4px/);
});

test("静态检查负例：JS 语法与浏览器全局、WXML 可选链/箭头/方法调用/缺失 handler/href", () => {
  assert.ok(Checker.checkJavaScript("const = ;", "坏.js").some((error) => error.includes("语法")));
  for (const source of ["document.createElement('canvas')", "window.location.href", "localStorage.getItem('x')", "fetch('/x')", "globalThis.document"]) {
    assert.ok(Checker.checkJavaScript(source, "浏览器.js").length > 0, source);
  }
  assert.deepEqual(Checker.checkJavaScript("const value = 'document'; // window\nwx.getWindowInfo(); canvas.requestAnimationFrame(function(){});", "微信.js"), []);
  for (const expression of ["item?.name", "items.map(x => x.id)", "item.title.toUpperCase()", "format(value)", "value['trim']()", "(format)(value)"]) {
    assert.ok(Checker.checkWxml("<view>{{" + expression + "}}</view>", "坏.wxml").length > 0, expression);
  }
  assert.ok(Checker.checkWxml('<button bindtap="missing"></button>', "坏.wxml", new Set(["onTap"])).some((error) => error.includes("handler")));
  assert.ok(Checker.checkWxml('<a href="/pages/home/index">返回</a>', "坏.wxml").length > 0);
  assert.deepEqual(Checker.checkWxml('<view wx:if="{{item.on ? true : false}}"><button bindtap="onTap">{{items[index].name}}</button></view>', "好.wxml", new Set(["onTap"])), []);
});
