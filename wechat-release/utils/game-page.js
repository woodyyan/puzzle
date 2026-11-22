const Core = require('../generated/puzzle-core');
const Content = require('./content');
const Resources = require('./resources');
const Progress = require('./progress');
const Sound = require('./sound');
const Navigation = require('./navigation');
const Config = require('../config');

const COLORS = ['#f0b24a', '#e76a3a', '#27b08a', '#ffffff'];

module.exports = function createGamePage(tid, packageRoot) {
  const fixedTheme = tid === undefined ? null : Content.theme(tid);
  if (tid !== undefined && (!fixedTheme || fixedTheme.id !== tid)) throw new Error('无效故事主题：' + tid);
  return {
  data: {
    title: '', lv: 1, total: 0, moves: 0, clock: '0:00', gridLabel: '',
    boardWidth: 1, boardHeight: 1, screenHeight: 0,
    loading: true, loadingText: '正在准备图片…', fxOn: true, muted: false,
    completed: false, sheetOpen: false, hasNext: false, caption: '', winStars: []
  },

  onLoad(options = {}) {
    if (!fixedTheme && !packageRoot && Config.resourceMode === 'packaged') {
      this._redirecting = true;
      wx.redirectTo({ url: Navigation.url('game', options.tid, options) });
      return;
    }
    this._redirecting = false;
    this._alive = true;
    this._visible = true;
    this._ready = false;
    this._loadToken = 0;
    this._layoutToken = 0;
    this._elapsed = 0;
    this._runningSince = null;
    this._effects = [];
    this._theme = fixedTheme || (packageRoot ? Navigation.themeForRoot(options.tid, packageRoot) : Content.theme(options.tid));
    const requested = Number(options.lv) || 1;
    this._lv = Math.max(1, Math.min(Math.floor(requested), this._theme.pages.length, Progress.theme(this._theme.id).unlocked));
    const info = wx.getWindowInfo();
    this._pixelRatio = info.pixelRatio || 1;
    this.setData({
      title: this._theme.title, total: this._theme.pages.length, lv: this._lv,
      screenHeight: info.windowHeight, fxOn: Progress.fxEnabled(), muted: Sound.isMuted()
    });
  },

  onReady() {
    if (this._redirecting || !this._alive) return;
    this.createSelectorQuery().select('#puzzle-canvas').fields({ node: true, size: true }).exec((result) => {
      if (!this._alive) return;
      if (!result[0] || !result[0].node) {
        this.setData({ loadingText: '画布尚未就绪，请返回章节后再进入。' });
        return;
      }
      this._canvas = result[0].node;
      this._ctx = this._canvas.getContext('2d');
      this._loadLevel(this._lv);
    });
  },

  onShow() {
    if (this._redirecting || !this._alive) return;
    this._visible = true;
    this.setData({ fxOn: Progress.fxEnabled(), muted: Sound.isMuted() });
    if (this._ready) {
      this._resumeTimer();
      this._requestDraw();
    }
  },

  onHide() {
    if (this._redirecting || !this._alive) return;
    this._visible = false;
    this._pauseTimer();
    this._drag = null;
    this._peek = false;
    this._stopFrame();
  },

  onUnload() {
    if (this._redirecting || !this._alive) return;
    this._alive = false;
    this._visible = false;
    this._loadToken++;
    this._layoutToken++;
    this._pauseTimer();
    this._stopFrame();
    this._drag = null;
    this._effects = [];
    Resources.unpin(this._pinnedAsset);
    this._pinnedAsset = null;
    if (this._image) {
      this._image.onload = null;
      this._image.onerror = null;
    }
    Sound.dispose();
  },

  onResize(event) {
    if (this._redirecting || !this._alive) return;
    const info = wx.getWindowInfo();
    this._pixelRatio = info.pixelRatio || 1;
    this._drag = null;
    this._peek = false;
    this._snap = null;
    this.setData({ screenHeight: event.size.windowHeight || info.windowHeight }, () => {
      if (this._image && this._imageLoaded) this._fitBoard(false, this._loadToken);
    });
  },

  _loadLevel(lv) {
    this._pauseTimer();
    this._stopFrame();
    const token = ++this._loadToken;
    this._layoutToken++;
    this._lv = lv;
    this._page = Content.level(this._theme.id, lv);
    this._ready = false;
    this._imageLoaded = false;
    this._image = null;
    this._slots = null;
    this._drag = null;
    this._peek = false;
    this._completed = false;
    this._effects = [];
    this._snap = null;
    this._hint = null;
    this._elapsed = 0;
    this._combo = 0;
    this.setData({
      lv, moves: 0, clock: '0:00', gridLabel: '', loading: true,
      loadingText: '正在准备图片…', completed: false, sheetOpen: false,
      caption: this._page.caption || '', hasNext: lv < this._theme.pages.length
    });
    Resources.unpin(this._pinnedAsset);
    this._pinnedAsset = this._page.img;
    Resources.pin(this._pinnedAsset);
    Resources.ensure(this._page.img).then((path) => {
      if (!this._alive || token !== this._loadToken) return;
      const image = this._canvas.createImage();
      image.onload = () => {
        if (!this._alive || token !== this._loadToken) return;
        this._image = image;
        this._imageLoaded = true;
        this._aspect = Resources.aspect(this._page.img) || image.width / image.height || Core.RULES.defaultAspect;
        this._fitBoard(true, token);
        Resources.prefetch(this._theme.pages.slice(lv, lv + 2).map((page) => page.img));
      };
      image.onerror = () => this._imageFailed(token);
      image.src = path;
    }).catch(() => this._imageFailed(token));
  },

  _imageFailed(token) {
    if (!this._alive || token !== this._loadToken) return;
    this._ready = false;
    this.setData({ loading: true, loadingText: '图片暂未加载，请返回章节后再进入。' });
  },

  _fitBoard(initialize, token) {
    const layout = ++this._layoutToken;
    this._ready = false;
    this.createSelectorQuery().select('#board-wrap').boundingClientRect().exec((result) => {
      if (!this._alive || token !== this._loadToken || layout !== this._layoutToken) return;
      const wrap = result[0];
      if (!wrap || wrap.width <= 8 || wrap.height <= 8) {
        this.setData({ loading: true, loadingText: '可用画布尺寸不足，请返回章节后再进入。' });
        return;
      }
      const availableW = wrap.width - 8;
      const availableH = wrap.height - 8;
      const size = Core.fitSize(availableW, availableH, this._aspect);
      this._width = Math.floor(size.width);
      this._height = Math.floor(size.height);
      if (initialize || !this._slots) {
        const grid = Core.adaptiveGrid(this._page.c, this._page.r, availableW, availableH, this._aspect);
        this._c = grid.c;
        this._r = grid.r;
        this._resetRoundState();
      }
      this._cellW = this._width / this._c;
      this._cellH = this._height / this._r;
      const scale = Math.min(this._pixelRatio, 1365 / Math.max(this._width, this._height));
      this._canvas.width = Math.max(1, Math.floor(this._width * scale));
      this._canvas.height = Math.max(1, Math.floor(this._height * scale));
      this._ctx.setTransform(scale, 0, 0, scale, 0, 0);
      this.setData({
        boardWidth: this._width, boardHeight: this._height,
        gridLabel: this._c + ' × ' + this._r, loading: false
      }, () => {
        if (!this._alive || token !== this._loadToken || layout !== this._layoutToken) return;
        this.createSelectorQuery().select('#puzzle-canvas').boundingClientRect().exec((bounds) => {
          if (!this._alive || token !== this._loadToken || layout !== this._layoutToken) return;
          this._bounds = bounds[0];
          this._ready = !!this._bounds && this._bounds.width > 0 && this._bounds.height > 0;
          if (!this._ready) {
            this.setData({ loading: true, loadingText: '画布尚未就绪，请返回章节后再进入。' });
            return;
          }
          this._requestDraw();
          this._resumeTimer();
        });
      });
    });
  },

  _resetRoundState() {
    this._pauseTimer();
    const order = Array.from({ length: this._c * this._r }, (_, index) => index);
    do { this._slots = Core.shuffle(order, Math.random); } while (Core.isSolved(this._slots));
    this._grouping = Core.computeGroups(this._slots, this._c, this._r);
    this._elapsed = 0;
    this._moves = 0;
    this._combo = 0;
    this._completed = false;
    this._drag = null;
    this._peek = false;
    this._hint = null;
    this._snap = null;
    this._effects = [];
    this.setData({ moves: 0, clock: '0:00', completed: false, sheetOpen: false, winStars: [] });
  },

  _elapsedNow() {
    return this._elapsed + (this._runningSince === null ? 0 : Date.now() - this._runningSince);
  },

  _updateClock() {
    if (!this._alive) return;
    const seconds = Math.floor(this._elapsedNow() / 1000);
    const clock = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    if (clock !== this.data.clock) this.setData({ clock });
  },

  _pauseTimer() {
    if (this._runningSince !== null) {
      this._elapsed += Date.now() - this._runningSince;
      this._runningSince = null;
    }
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._updateClock();
  },

  _resumeTimer() {
    if (!this._alive || !this._visible || !this._ready || this._completed || this._runningSince !== null) return;
    this._runningSince = Date.now();
    this._timer = setInterval(() => this._updateClock(), 1000);
  },

  _stopFrame() {
    if (this._frame !== undefined && this._frame !== null && this._canvas) {
      this._canvas.cancelAnimationFrame(this._frame);
    }
    this._frame = null;
  },

  _requestDraw() {
    if (!this._alive || !this._visible || !this._ready || this._frame !== undefined && this._frame !== null) return;
    this._frame = this._canvas.requestAnimationFrame(() => {
      this._frame = null;
      if (!this._alive || !this._visible || !this._ready) return;
      if (this._draw(Date.now())) this._requestDraw();
    });
  },

  _draw(now) {
    const ctx = this._ctx;
    ctx.clearRect(0, 0, this._width, this._height);
    ctx.fillStyle = '#e9e3d8';
    ctx.fillRect(0, 0, this._width, this._height);
    if (this._peek || this._completed) {
      ctx.drawImage(this._image, 0, 0, this._image.width, this._image.height, 0, 0, this._width, this._height);
    } else {
      const drag = this._drag;
      const snap = this.data.fxOn && this._snap && now - this._snap.start < 160 ? this._snap : null;
      const lifted = drag ? drag.members : (snap ? snap.members : null);
      for (let pos = 0; pos < this._slots.length; pos++) {
        if (!lifted || !lifted.has(pos)) this._drawPiece(pos, now);
      }
      if (lifted) {
        const center = drag ? drag.center : snap.center;
        const scale = drag ? (this.data.fxOn ? 1.025 : 1) : 1 + .045 * Math.sin((now - snap.start) / 160 * Math.PI);
        ctx.save();
        ctx.translate(center.x + (drag ? drag.dx : 0), center.y + (drag ? drag.dy : 0));
        ctx.scale(scale, scale);
        ctx.translate(-center.x, -center.y);
        lifted.forEach((pos) => this._drawPiece(pos, now));
        ctx.restore();
      }
    }
    const seam = Core.RULES.seam;
    ctx.fillStyle = '#e9e3d8';
    ctx.fillRect(0, 0, this._width, seam);
    ctx.fillRect(0, this._height - seam, this._width, seam);
    ctx.fillRect(0, 0, seam, this._height);
    ctx.fillRect(this._width - seam, 0, seam, this._height);
    if (this.data.fxOn) this._drawEffects(now);
    const hintActive = this._hint && now < this._hint.until;
    const snapActive = this.data.fxOn && this._snap && now - this._snap.start < 160;
    return !!(hintActive || snapActive || this._effects.length);
  },

  _drawPiece(pos, now) {
    const ctx = this._ctx;
    const rc = Core.rcOf(pos, this._c);
    const x = rc.col * this._cellW;
    const y = rc.row * this._cellH;
    const rect = Core.sliceRect(this._slots[pos], this._c, this._r, this._image.width, this._image.height);
    ctx.drawImage(this._image, rect.sx, rect.sy, rect.sw, rect.sh, x, y, this._cellW, this._cellH);
    const gid = this._grouping.groupId[pos];
    const seam = Core.RULES.seam;
    ctx.fillStyle = '#e9e3d8';
    if (rc.row === 0 || this._grouping.groupId[pos - this._c] !== gid) ctx.fillRect(x, y, this._cellW, seam);
    if (rc.row === this._r - 1 || this._grouping.groupId[pos + this._c] !== gid) ctx.fillRect(x, y + this._cellH - seam, this._cellW, seam);
    if (rc.col === 0 || this._grouping.groupId[pos - 1] !== gid) ctx.fillRect(x, y, seam, this._cellH);
    if (rc.col === this._c - 1 || this._grouping.groupId[pos + 1] !== gid) ctx.fillRect(x + this._cellW - seam, y, seam, this._cellH);
    if (this._hint && now < this._hint.until && this._hint.positions.indexOf(pos) >= 0) {
      ctx.strokeStyle = '#27b08a';
      ctx.lineWidth = 3;
      ctx.strokeRect(x + 2, y + 2, this._cellW - 4, this._cellH - 4);
    }
  },

  _point(touch) {
    if (!touch || !this._bounds) return null;
    const bounds = this._bounds;
    if (typeof touch.clientX === 'number' && typeof touch.clientY === 'number') {
      return { x: (touch.clientX - bounds.left) * this._width / bounds.width, y: (touch.clientY - bounds.top) * this._height / bounds.height };
    }
    if (typeof touch.pageX === 'number' && typeof touch.pageY === 'number') {
      return { x: (touch.pageX - bounds.left) * this._width / bounds.width, y: (touch.pageY - bounds.top) * this._height / bounds.height };
    }
    // Canvas 专用事件的 x / y 已相对于画布，不再扣除安全区和页面偏移。
    if (typeof touch.x === 'number' && typeof touch.y === 'number') {
      return { x: touch.x * this._width / bounds.width, y: touch.y * this._height / bounds.height };
    }
    return null;
  },

  _trackedTouch(touches) {
    if (!touches || !this._drag) return null;
    for (let index = 0; index < touches.length; index++) {
      if (touches[index].identifier === this._drag.identifier) return touches[index];
    }
    return null;
  },

  _center(positions) {
    let x = 0;
    let y = 0;
    positions.forEach((pos) => {
      const rc = Core.rcOf(pos, this._c);
      x += (rc.col + .5) * this._cellW;
      y += (rc.row + .5) * this._cellH;
    });
    return { x: x / positions.length, y: y / positions.length };
  },

  onTouchStart(event) {
    if (!this._ready || this._completed || this._peek || this._drag || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const point = this._point(touch);
    if (!point || point.x < 0 || point.y < 0 || point.x >= this._width || point.y >= this._height) return;
    const pos = Core.posOf(Math.floor(point.y / this._cellH), Math.floor(point.x / this._cellW), this._c);
    const grp = this._grouping.groups[this._grouping.groupId[pos]].slice();
    Sound.unlock();
    Sound.pickup();
    this._hint = null;
    this._snap = null;
    this._drag = { grp, members: new Set(grp), center: this._center(grp), identifier: touch.identifier, start: point, dx: 0, dy: 0, moved: false };
    this._requestDraw();
  },

  onTouchMove(event) {
    const point = this._point(this._trackedTouch(event.touches));
    if (!point || !this._drag) return;
    this._updateDrag(point);
    this._requestDraw();
  },

  _updateDrag(point) {
    const drag = this._drag;
    drag.dx = point.x - drag.start.x;
    drag.dy = point.y - drag.start.y;
    if (Math.abs(drag.dx) > Core.RULES.dragThreshold || Math.abs(drag.dy) > Core.RULES.dragThreshold) drag.moved = true;
  },

  onTouchEnd(event) {
    if (!this._drag) return;
    const touch = this._trackedTouch(event.changedTouches);
    if (!touch) return;
    const point = this._point(touch);
    if (point) this._updateDrag(point);
    const drag = this._drag;
    this._drag = null;
    if (!drag.moved) {
      Sound.drop();
      this._requestDraw();
      return;
    }
    const dCol = Math.round(drag.dx / this._cellW);
    const dRow = Math.round(drag.dy / this._cellH);
    const result = Core.translateGroup(this._slots, this._c, this._r, drag.grp, dCol, dRow);
    if (!result || dCol === 0 && dRow === 0) {
      if (this.data.fxOn) this._snap = { members: new Set(drag.grp), center: drag.center, start: Date.now() };
      this._requestDraw();
      return;
    }
    this._slots = result.slots;
    this._grouping = Core.computeGroups(this._slots, this._c, this._r);
    this._moves++;
    this.setData({ moves: this._moves });
    const targets = drag.grp.map((pos) => {
      const rc = Core.rcOf(pos, this._c);
      return Core.posOf(rc.row + dRow, rc.col + dCol, this._c);
    });
    const center = this._center(targets);
    if (this.data.fxOn) {
      const members = new Set();
      targets.forEach((pos) => this._grouping.groups[this._grouping.groupId[pos]].forEach((member) => members.add(member)));
      this._snap = { members, center, start: Date.now() };
    }
    if (result.after > result.before) {
      this._combo++;
      Sound.merge(this._combo);
      if (this.data.fxOn) this._burst(center, this._combo);
    } else {
      this._combo = 0;
      Sound.drop();
    }
    if (Core.isSolved(this._slots)) this._complete();
    this._requestDraw();
  },

  onTouchCancel() {
    this._drag = null;
    this._requestDraw();
  },

  onHint() {
    if (!this._ready || this._completed || this._drag || this._peek) return;
    Sound.unlock();
    const positions = Core.hintPositions(this._slots);
    if (positions.length) {
      this._hint = { positions, until: Date.now() + 1100 };
      this._requestDraw();
    }
  },

  onPeekStart() {
    if (!this._ready || this._drag) return;
    Sound.unlock();
    this._peek = true;
    this._requestDraw();
  },

  onPeekMove() {},

  onPeekEnd() {
    this._peek = false;
    this._requestDraw();
  },

  onShuffle() {
    if (!this._ready || this._completed) return;
    Sound.unlock();
    this._resetRoundState();
    this._resumeTimer();
    this._requestDraw();
  },

  onToggleFx() {
    const fxOn = !this.data.fxOn;
    Progress.setFx(fxOn);
    this.setData({ fxOn });
    if (!fxOn) {
      this._effects = [];
      this._snap = null;
    }
    this._requestDraw();
  },

  onToggleSound() {
    Sound.unlock();
    Sound.setMuted(!Sound.isMuted());
    this.setData({ muted: Sound.isMuted() });
  },

  _complete() {
    this._completed = true;
    this._pauseTimer();
    this._hint = null;
    this._snap = null;
    const star = Core.starsFor(this._moves, this._slots.length);
    Progress.complete(this._theme.id, this._lv, star);
    Sound.win();
    this.setData({
      completed: true, sheetOpen: true,
      winStars: [1, 2, 3].map((id) => ({ id, on: id <= star })),
      hasNext: this._lv < this._theme.pages.length
    });
    if (this.data.fxOn) this._confetti();
  },

  onCollapseSheet() {
    this.setData({ sheetOpen: false });
  },

  onOpenSheet() {
    if (this._completed) this.setData({ sheetOpen: true });
  },

  onSheetTouch() {},

  onReplay() {
    if (!this._ready || !this._completed) return;
    Sound.unlock();
    this._resetRoundState();
    this._resumeTimer();
    this._requestDraw();
  },

  onNext() {
    if (!this._completed || this._lv >= this._theme.pages.length) return;
    Sound.unlock();
    this._loadLevel(this._lv + 1);
  },

  onChooseChapter() {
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
  },

  _burst(center, combo) {
    const start = Date.now();
    const count = combo >= 3 ? 16 : 10;
    for (let index = 0; index < count; index++) {
      const angle = Math.random() * Math.PI * 2;
      const distance = 24 + Math.random() * 42;
      this._effects.push({ kind: 'particle', start, duration: 550, x: center.x, y: center.y, dx: Math.cos(angle) * distance, dy: Math.sin(angle) * distance - 14, color: COLORS[index % COLORS.length] });
    }
    if (combo >= 2) this._effects.push({ kind: 'combo', start, duration: 650, x: center.x, y: center.y, text: '×' + combo });
  },

  _confetti() {
    const start = Date.now();
    for (let index = 0; index < 72; index++) {
      this._effects.push({
        kind: 'ribbon', start, duration: 1800,
        x: Math.random() * this._width, y: -20 - Math.random() * this._height * .35,
        dx: (Math.random() - .5) * 100, dy: this._height + 140 + Math.random() * 140,
        width: 4 + Math.random() * 5, height: 7 + Math.random() * 7,
        rotation: Math.random() * Math.PI, spin: (Math.random() - .5) * 9,
        color: COLORS[index % COLORS.length]
      });
    }
  },

  _drawEffects(now) {
    const ctx = this._ctx;
    this._effects = this._effects.filter((effect) => now - effect.start < effect.duration);
    this._effects.forEach((effect) => {
      const t = Math.min(1, Math.max(0, (now - effect.start) / effect.duration));
      ctx.save();
      ctx.globalAlpha = 1 - t;
      if (effect.kind === 'particle') {
        const ease = 1 - Math.pow(1 - t, 3);
        ctx.fillStyle = effect.color;
        ctx.beginPath();
        ctx.arc(effect.x + effect.dx * ease, effect.y + effect.dy * ease, 3.5 * (1 - t * .7), 0, Math.PI * 2);
        ctx.fill();
      } else if (effect.kind === 'combo') {
        ctx.translate(effect.x, effect.y - t * 44);
        const scale = t < .2 ? .6 + t * 3 : 1.2 - (t - .2) * .25;
        ctx.scale(scale, scale);
        ctx.fillStyle = '#e76a3a';
        ctx.font = 'bold 22px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(effect.text, 0, 0);
      } else {
        ctx.translate(effect.x + effect.dx * t, effect.y + effect.dy * t);
        ctx.rotate(effect.rotation + effect.spin * t);
        ctx.fillStyle = effect.color;
        ctx.fillRect(-effect.width / 2, -effect.height / 2, effect.width, effect.height);
      }
      ctx.restore();
    });
  }
  };
};
