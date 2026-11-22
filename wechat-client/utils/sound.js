let context = null;
let muted = false;
let enabled = true;
const timers = new Set();

function unlock() {
  if (!enabled || !wx.createWebAudioContext) return null;
  try {
    if (!context) context = wx.createWebAudioContext();
    if (context.state === 'suspended') context.resume().catch(() => {});
    return context;
  } catch (error) { enabled = false; return null; }
}
function blip(opt) {
  if (muted) return;
  const ac = unlock();
  if (!ac || !ac.createOscillator || !ac.createGain) return;
  try {
    const t = ac.currentTime;
    const d = opt.d || .1;
    const oscillator = ac.createOscillator();
    const gain = ac.createGain();
    oscillator.type = opt.type || 'sine';
    oscillator.frequency.setValueAtTime(opt.f0, t);
    if (opt.f1) oscillator.frequency.exponentialRampToValueAtTime(opt.f1, t + d);
    gain.gain.setValueAtTime(.0001, t);
    gain.gain.exponentialRampToValueAtTime(opt.v == null ? .14 : opt.v, t + .008);
    gain.gain.exponentialRampToValueAtTime(.0001, t + d);
    oscillator.connect(gain);
    gain.connect(ac.destination);
    oscillator.start(t);
    oscillator.stop(t + d + .03);
  } catch (error) { enabled = false; }
}
function schedule(fn, delay) {
  const id = setTimeout(() => { timers.delete(id); fn(); }, delay);
  timers.add(id);
}
function pickup() { blip({ type: 'sine', f0: 480, f1: 680, d: .1, v: .09 }); }
function drop() { blip({ type: 'triangle', f0: 320, f1: 150, d: .07, v: .16 }); }
function merge(combo) {
  const k = Math.min(1.6, 1 + .07 * ((combo || 1) - 1));
  blip({ type: 'triangle', f0: 523.25 * k, f1: 784 * k, d: .09, v: .15 });
  schedule(() => blip({ type: 'sine', f0: 1318.5 * k, d: .2, v: .14 }), 70);
  schedule(() => blip({ type: 'sine', f0: 1760 * k, d: .14, v: .07 }), 150);
}
function win() {
  [523.25, 659.25, 783.99, 1046.5].forEach((f0, index) => {
    schedule(() => blip({ type: 'sine', f0, d: .18, v: .14 }), index * 90);
  });
}
function setMuted(value) { muted = !!value; }
function isMuted() { return muted; }
function dispose() {
  timers.forEach(clearTimeout);
  timers.clear();
  if (context) {
    try { const closing = context.close(); if (closing && closing.catch) closing.catch(() => {}); } catch (error) {}
  }
  context = null;
  enabled = true;
}

module.exports = { unlock, pickup, drop, merge, win, setMuted, isMuted, dispose };
