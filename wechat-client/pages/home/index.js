const Content = require('../../utils/content');
const Resources = require('../../utils/resources');
const Progress = require('../../utils/progress');
const Navigation = require('../../utils/navigation');
const Config = require('../../config');

Page({
  data: { themes: [] },

  onLoad() {
    this._alive = true;
    this._coverJobs = new Set();
  },

  onShow() {
    Progress.load();
    const themes = Content.themes().map((theme) => {
      const total = theme.pages.length;
      const done = Math.max(0, Math.min(Progress.theme(theme.id).unlocked - 1, total));
      return {
        id: theme.id,
        title: theme.title,
        cover: Config.resourceMode === 'packaged' ? Content.cover(theme.id) : Content.src(theme.cover),
        asset: theme.cover,
        total,
        done,
        percent: total ? Math.round(done / total * 100) : 0,
        finished: done === total
      };
    });
    this.setData({ themes });
  },

  onUnload() {
    this._alive = false;
  },

  onThemeTap(event) {
    const tid = event.currentTarget.dataset.tid;
    wx.navigateTo({ url: Navigation.url('chapter', tid) });
  },

  onCoverLoad(event) {
    if (Config.resourceMode === 'packaged') return;
    const tid = event.currentTarget.dataset.tid;
    const index = this.data.themes.findIndex((theme) => theme.id === tid);
    if (index < 0) return;
    const theme = this.data.themes[index];
    if (this._coverJobs.has(theme.asset)) return;
    this._coverJobs.add(theme.asset);
    Resources.ensure(theme.asset).then((path) => {
      if (!this._alive) return;
      const current = this.data.themes.findIndex((item) => item.id === tid);
      if (current >= 0) this.setData({ ['themes[' + current + '].cover']: path });
    }).catch(() => {
      this._coverJobs.delete(theme.asset);
    });
  },

  onReset() {
    wx.showModal({
      title: '重置全部进度',
      content: '会清除所有故事的关卡进度和星级，已缓存图片与动效设置不会改变。确定重置吗？',
      confirmText: '重置',
      confirmColor: '#e76a3a',
      success: (result) => {
        if (!result.confirm || !this._alive) return;
        Progress.reset();
        this.onShow();
      }
    });
  }
});
