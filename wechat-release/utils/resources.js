const Catalog = require('../generated/catalog');
const Config = require('../config');
const Packaged = require('../generated/packaged-assets');

function bundled(assetPath) {
  const item = Packaged.assets[assetPath];
  if (!item) throw new Error('关卡图片没有分包映射：' + assetPath);
  return item;
}
function aspect(assetPath) {
  if (Config.resourceMode !== 'packaged') return undefined;
  const item = bundled(assetPath);
  return item.sourceWidth / item.sourceHeight;
}
const INDEX_KEY = 'puzzle_wechat_assets_v1';
const pending = Object.create(null);
const pins = Object.create(null);
const queue = [];
let active = 0;
let reservedBytes = 0;
let manager = null;
let directory = '';
let entries = null;

function meta(assetPath) {
  const item = Catalog.assets[assetPath];
  if (!item) throw new Error('关卡资源不在内容清单中：' + assetPath);
  return item;
}
function url(assetPath) {
  if (Config.resourceMode === 'packaged') return '/' + bundled(assetPath).path;
  const item = meta(assetPath);
  return Config.resourceBase.replace(/\/+$/, '') + '/' + assetPath + '?v=' + item.hash.slice(0, 16);
}
function initialize() {
  if (manager) return;
  manager = wx.getFileSystemManager();
  directory = wx.env.USER_DATA_PATH + '/puzzle-assets';
  try { manager.mkdirSync(directory, true); }
  catch (error) { manager.accessSync(directory); }
  const saved = wx.getStorageSync(INDEX_KEY);
  entries = saved && typeof saved === 'object' ? saved : {};
}
function persistIndex() { wx.setStorageSync(INDEX_KEY, entries); }
function filePath(item) { return directory + '/' + item.hash + '.webp'; }
function present(path, size) {
  try {
    const stats = manager.statSync(path);
    return stats.isFile() && stats.size === size;
  } catch (error) { return false; }
}
function cached(assetPath) {
  if (Config.resourceMode === 'packaged') return '/' + bundled(assetPath).path;
  const item = meta(assetPath);
  initialize();
  const path = filePath(item);
  if (!present(path, item.bytes)) return '';
  return path;
}
function pin(assetPath) {
  if (Config.resourceMode === 'packaged') { bundled(assetPath); return; }
  const id = meta(assetPath).hash;
  pins[id] = (pins[id] || 0) + 1;
}
function unpin(assetPath) {
  if (!assetPath || Config.resourceMode === 'packaged') return;
  const id = meta(assetPath).hash;
  pins[id] = Math.max(0, (pins[id] || 0) - 1);
}
function makeRoom(bytes, id) {
  let used = Object.keys(entries).reduce((sum, key) => sum + (entries[key].bytes || 0), 0);
  const stale = Object.keys(entries).filter((key) => key !== id && !pins[key]).sort((a, b) => entries[a].usedAt - entries[b].usedAt);
  for (const key of stale) {
    if (used + reservedBytes + bytes <= Config.cacheLimitBytes) break;
    const entry = entries[key];
    const expectedPath = directory + '/' + key + '.webp';
    if (/^[a-f0-9]{64}$/.test(key) && entry.path === expectedPath) {
      try { manager.unlinkSync(expectedPath); }
      catch (error) { if (present(expectedPath, entry.bytes)) throw error; }
    }
    used -= entry.bytes || 0;
    delete entries[key];
  }
  if (used + reservedBytes + bytes > Config.cacheLimitBytes) throw new Error('本地图片缓存空间不足');
}
function download(assetPath) {
  const item = meta(assetPath);
  initialize();
  return new Promise((resolve, reject) => {
    wx.downloadFile({
      url: url(assetPath),
      success(result) {
        if (result.statusCode !== 200 || !result.tempFilePath) {
          reject(new Error('图片下载失败：HTTP ' + result.statusCode));
          return;
        }
        manager.getFileInfo({
          filePath: result.tempFilePath, digestAlgorithm: 'sha256',
          success(info) {
            if (info.size !== item.bytes || info.digest !== item.hash) {
              reject(new Error('图片与内容清单不一致，请同步资源'));
              return;
            }
            const path = filePath(item);
            try { makeRoom(item.bytes, item.hash); }
            catch (error) { reject(error); return; }
            reservedBytes += item.bytes;
            try {
              manager.copyFile({
                srcPath: result.tempFilePath, destPath: path,
                success() {
                  reservedBytes -= item.bytes;
                  if (!present(path, item.bytes)) { reject(new Error('图片未完整保存')); return; }
                  entries[item.hash] = { path, bytes: item.bytes, usedAt: Date.now() };
                  try { persistIndex(); } catch (error) { reject(error); return; }
                  resolve(path);
                },
                fail(error) { reservedBytes -= item.bytes; reject(error); }
              });
            } catch (error) { reservedBytes -= item.bytes; reject(error); }
          },
          fail: reject
        });
      },
      fail: reject
    });
  });
}
function pump() {
  while (active < Config.downloadConcurrency && queue.length) {
    queue.sort((a, b) => a.priority - b.priority);
    const job = queue.shift();
    job.started = true;
    active++;
    download(job.assetPath).then(job.resolve, job.reject).then(() => {
      active--;
      delete pending[job.id];
      pump();
    });
  }
}
function enqueue(assetPath, priority) {
  const item = meta(assetPath);
  const hit = cached(assetPath);
  if (hit) {
    entries[item.hash] = { path: hit, bytes: item.bytes, usedAt: Date.now() };
    persistIndex();
    return Promise.resolve(hit);
  }
  if (pending[item.hash]) {
    const current = pending[item.hash];
    if (!current.job.started) current.job.priority = Math.min(current.job.priority, priority);
    return current.promise;
  }
  let job;
  const promise = new Promise((resolve, reject) => {
    job = { assetPath, priority, id: item.hash, resolve, reject, started: false };
    queue.push(job);
  });
  pending[item.hash] = { promise, job };
  pump();
  return promise;
}
function ensure(assetPath) {
  if (Config.resourceMode === 'packaged') {
    try { return Promise.resolve('/' + bundled(assetPath).path); }
    catch (error) { return Promise.reject(error); }
  }
  try { return enqueue(assetPath, 0); }
  catch (error) { return Promise.reject(error); }
}
function prefetch(paths) {
  if (Config.resourceMode === 'packaged') return;
  paths.forEach((path) => {
    try { enqueue(path, 1).catch(() => {}); }
    catch (error) { /* 预取不阻塞当前关卡。 */ }
  });
}

module.exports = { url, cached, ensure, prefetch, pin, unpin, aspect };
