const Content = require('./content');
const Resources = require('./resources');
const Progress = require('./progress');
const Navigation = require('./navigation');
const Config = require('../config');

module.exports = function createReaderPage(tid, packageRoot) {
  const fixedTheme = tid === undefined ? null : Content.theme(tid);
  if (tid !== undefined && (!fixedTheme || fixedTheme.id !== tid)) throw new Error('无效故事主题：' + tid);
  return {
  data: { title: '', pages: [], current: 0, pageNumber: 1, total: 0, caption: '', currentUnlocked: true },

  onLoad(options = {}) {
    if (!fixedTheme && !packageRoot && Config.resourceMode === 'packaged') {
      this._redirecting = true;
      wx.redirectTo({ url: Navigation.url('reader', options.tid, options) });
      return;
    }
    this._redirecting = false;
    this._alive = true;
    this._theme = fixedTheme || (packageRoot ? Navigation.themeForRoot(options.tid, packageRoot) : Content.theme(options.tid));
    this._jobs = new Set();
    this._pins = new Set();
    this._index = Math.max(0, Math.min(Math.floor(Number(options.index) || 0), this._theme.pages.length - 1));
  },

  onShow() {
    if (this._redirecting || !this._alive) return;
    const unlocked = Progress.theme(this._theme.id).unlocked;
    const pages = this._theme.pages.map((page, index) => ({
      index,
      number: index + 1,
      unlocked: index + 1 <= unlocked,
      src: index + 1 <= unlocked ? Content.src(page.img) : '',
      caption: index + 1 <= unlocked ? page.caption || '' : '',
      asset: page.img
    }));
    const page = pages[this._index];
    this.setData({
      title: this._theme.title, pages, current: this._index,
      pageNumber: this._index + 1, total: pages.length,
      caption: page.caption, currentUnlocked: page.unlocked
    }, () => this._ensureNearby(this._index));
  },

  onUnload() {
    if (this._redirecting || !this._alive) return;
    this._alive = false;
    this._pins.forEach((asset) => Resources.unpin(asset));
    this._pins.clear();
  },

  onPageChange(event) {
    const current = event.detail.current;
    const page = this.data.pages[current];
    if (!page) return;
    this._index = current;
    this.setData({ current, pageNumber: current + 1, caption: page.caption, currentUnlocked: page.unlocked });
    this._ensureNearby(current);
  },

  _ensureNearby(current) {
    if (!this._alive) return;
    const start = Math.max(0, current - 1);
    const end = Math.min(this.data.pages.length - 1, current + 1);
    const nextPins = new Set();
    for (let index = start; index <= end; index++) {
      const page = this.data.pages[index];
      if (page.unlocked) nextPins.add(page.asset);
    }
    this._pins.forEach((asset) => { if (!nextPins.has(asset)) Resources.unpin(asset); });
    nextPins.forEach((asset) => { if (!this._pins.has(asset)) Resources.pin(asset); });
    this._pins = nextPins;
    for (let index = start; index <= end; index++) {
      const page = this.data.pages[index];
      if (!page.unlocked || this._jobs.has(page.asset)) continue;
      this._jobs.add(page.asset);
      Resources.ensure(page.asset).then((path) => {
        this._jobs.delete(page.asset);
        if (!this._alive) return;
        const latest = this.data.pages[index];
        if (latest && latest.unlocked && latest.asset === page.asset) {
          this.setData({ ['pages[' + index + '].src']: path });
        }
      }).catch(() => this._jobs.delete(page.asset));
    }
  },

  onBack() {
    const pages = getCurrentPages();
    const previous = pages[pages.length - 2];
    if (previous && previous.route === Navigation.route('chapter', this._theme.id) &&
        ((!packageRoot && Config.resourceMode === 'packaged') ||
          (previous._theme ? previous._theme.id :
            (packageRoot ? Navigation.themeForRoot(previous.options && previous.options.tid, packageRoot) :
              Content.theme(previous.options && previous.options.tid)).id) === this._theme.id)) {
      wx.navigateBack();
    } else {
      wx.redirectTo({ url: Navigation.url('chapter', this._theme.id) });
    }
  }
  };
};
