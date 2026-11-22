const Core = require('../generated/puzzle-core');
const KEY = 'puzzle_wechat_progress_v1';
const FX_KEY = 'puzzle_wechat_fx_on';
let progress = null;

function load() {
  if (!progress) {
    const saved = wx.getStorageSync(KEY);
    progress = saved && saved.themes ? saved : Core.defaultProgress();
  }
  return progress;
}
function theme(tid) {
  const current = load();
  if (!current.themes[tid]) current.themes[tid] = { unlocked: 1, stars: {} };
  return current.themes[tid];
}
function complete(tid, lv, star) {
  progress = Core.advanceProgress(load(), tid, lv, star);
  wx.setStorageSync(KEY, progress);
  return progress;
}
function reset() {
  progress = Core.defaultProgress();
  wx.setStorageSync(KEY, progress);
}
function fxEnabled() { return wx.getStorageSync(FX_KEY) !== '0'; }
function setFx(enabled) { wx.setStorageSync(FX_KEY, enabled ? '1' : '0'); }

module.exports = { load, theme, complete, reset, fxEnabled, setFx };
