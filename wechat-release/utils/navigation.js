const Content = require('./content');
const Config = require('../config');

function route(kind, tid) {
  if (['chapter', 'game', 'reader'].indexOf(kind) < 0) throw new Error('未知页面类型：' + kind);
  const theme = Content.theme(tid);
  if (!theme || !Content.themes().some((item) => item.id === theme.id) || !/^[a-zA-Z0-9_-]+$/.test(theme.id)) {
    throw new Error('无效故事主题');
  }
  const page = 'pages/' + kind + '/index';
  if (Config.resourceMode !== 'packaged') return page;
  const Packaged = require('../generated/packaged-assets');
  const pack = Packaged.packages && Packaged.packages[theme.id];
  const root = pack && pack.root;
  const group = pack && Packaged.groups && Packaged.groups[pack.name];
  const allowedRoot = root === 'stories/' + theme.id ||
    (typeof root === 'string' && /^groups\/g\d{2}$/.test(root) && pack.name === root.slice('groups/'.length) &&
      group && group.root === root && Array.isArray(group.themeIds) && group.themeIds.includes(theme.id) &&
      Array.isArray(group.pages) && group.pages.includes(page));
  if (Packaged.schemaVersion !== 1 || !pack || !allowedRoot || !Array.isArray(pack.pages) || !pack.pages.includes(page)) {
    throw new Error('故事分包未配置：' + theme.id);
  }
  return root + '/' + page;
}

function themeForRoot(tid, packageRoot) {
  const Packaged = require('../generated/packaged-assets');
  const name = typeof packageRoot === 'string' ? packageRoot.slice('groups/'.length) : '';
  const group = Packaged.groups && Packaged.groups[name];
  if (Packaged.schemaVersion !== 1 || typeof packageRoot !== 'string' || !/^groups\/g\d{2}$/.test(packageRoot) ||
      !group || group.root !== packageRoot || !Array.isArray(group.themeIds) || !group.themeIds.length) {
    throw new Error('故事分组未配置：' + packageRoot);
  }
  const themes = Content.themes();
  const theme = themes.find((item) => item.id === tid) || themes.find((item) => item.id === group.themeIds[0]);
  if (!theme || !/^[a-zA-Z0-9_-]+$/.test(theme.id) || !group.themeIds.includes(theme.id)) {
    throw new Error('故事主题不属于分组：' + tid);
  }
  const pack = Packaged.packages && Packaged.packages[theme.id];
  if (!pack || pack.name !== name || pack.root !== packageRoot) {
    throw new Error('故事分包未配置：' + theme.id);
  }
  return theme;
}

function url(kind, tid, params = {}) {
  const theme = Content.theme(tid);
  const page = route(kind, theme.id);
  const query = ['tid=' + encodeURIComponent(theme.id)];
  Object.keys(params).forEach((key) => {
    if (key === 'tid' || params[key] === undefined || params[key] === null) return;
    query.push(encodeURIComponent(key) + '=' + encodeURIComponent(params[key]));
  });
  return '/' + page + '?' + query.join('&');
}

module.exports = { route, url, themeForRoot };
