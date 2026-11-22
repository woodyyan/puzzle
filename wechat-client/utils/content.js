const Catalog = require('../generated/catalog');
const Resources = require('./resources');
const Config = require('../config');
const Packaged = require('../generated/packaged-assets');

function themes() { return Catalog.themes; }
function theme(tid) { return Catalog.themes.find((item) => item.id === tid) || Catalog.themes[0]; }
function level(tid, lv) {
  const pages = theme(tid).pages;
  return pages[Math.max(0, Math.min(pages.length - 1, Math.floor(Number(lv) || 1) - 1))];
}
function src(assetPath) { return Resources.cached(assetPath) || Resources.url(assetPath); }

function cover(tid) {
  const item = theme(tid);
  if (Config.resourceMode !== 'packaged') return src(item.cover);
  const path = Packaged.covers[item.id];
  if (!path) throw new Error('主题封面没有发布映射：' + item.id);
  return '/' + path;
}

module.exports = { themes, theme, level, src, cover, version: Catalog.contentVersion };
