const Sound = require('./utils/sound');

App({
  onLaunch() {
    Sound.setMuted(false);
  }
});
