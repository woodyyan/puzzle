const Content = require('./content');
const Resources = require('./resources');
const Progress = require('./progress');
const Navigation = require('./navigation');
const Config = require('../config');

module.exports = function createChapterPage(tid, packageRoot) {
  const fixedTheme = tid === undefined ? null : Content.theme(tid);
  if (tid !== undefined && (!fixedTheme || fixedTheme.id !== tid)) throw new Error('无效故事主题：' + tid);
  return {
  data: { title: '', nodes: [], completed: 0, total: 0 },

  onLoad(options = {}) {
    if (!fixedTheme && !packageRoot && Config.resourceMode === 'packaged') {
      this._redirecting = true;
      wx.redirectTo({ url: Navigation.url('chapter', options.tid, options) });
      return;
    }
    this._redirecting = false;
    this._theme = fixedTheme || (packageRoot ? Navigation.themeForRoot(options.tid, packageRoot) : Content.theme(options.tid));
    this._alive = true;
    this._thumbJobs = new Set();
  },

  onShow() {
    if (this._redirecting || !this._alive) return;
    const theme = this._theme;
    const progress = Progress.theme(theme.id);
    const total = theme.pages.length;
    const nodes = theme.pages.map((page, index) => {
      const lv = index + 1;
      const star = progress.stars[lv] || 0;
      return {
        lv,
        unlocked: lv <= progress.unlocked,
        done: star > 0,
        current: lv === progress.unlocked && !star,
        state: lv > progress.unlocked ? 'locked' : (star > 0 ? 'done' : 'current'),
        side: index % 2 === 0 ? 'left' : 'right',
        thumb: star > 0 ? Content.src(page.img) : '',
        asset: page.img,
        starsText: '★★★'.slice(0, star)
      };
    });
    this.setData({ title: theme.title, nodes, total, completed: Math.max(0, Math.min(progress.unlocked - 1, total)) });
  },

  onUnload() {
    this._alive = false;
  },

  onBack() {
    const pages = getCurrentPages();
    const previous = pages[pages.length - 2];
    if (previous && previous.route === 'pages/home/index') wx.navigateBack();
    else wx.reLaunch({ url: '/pages/home/index' });
  },

  onLevelTap(event) {
    const lv = Number(event.currentTarget.dataset.lv);
    if (!Number.isInteger(lv) || lv < 1 || lv > this._theme.pages.length) return;
    if (lv > Progress.theme(this._theme.id).unlocked) return;
    wx.navigateTo({ url: Navigation.url('game', this._theme.id, { lv }) });
  },

  onRead() {
    const index = Math.max(0, Math.min(Progress.theme(this._theme.id).unlocked, this._theme.pages.length) - 1);
    wx.navigateTo({ url: Navigation.url('reader', this._theme.id, { index }) });
  },

  onThumbnailLoad(event) {
    const index = Number(event.currentTarget.dataset.index);
    const node = this.data.nodes[index];
    if (!node || this._thumbJobs.has(node.asset)) return;
    this._thumbJobs.add(node.asset);
    Resources.ensure(node.asset).then((path) => {
      if (this._alive && this.data.nodes[index].asset === node.asset) {
        this.setData({ ['nodes[' + index + '].thumb']: path });
      }
    }).catch(() => this._thumbJobs.delete(node.asset));
  }
  };
};
