"use strict";

function shouldKeepOutOfTaskbar(platform = process.platform) {
  return platform === "win32" || platform === "linux";
}

// Some shells can lose the creation-time skipTaskbar flag after showInactive()
// or shell/taskbar restart, so floating Clawd windows reassert it when shown.
function keepOutOfTaskbarForPlatform(w, platform = process.platform) {
  if (!w || w.isDestroyed()) return;
  if (shouldKeepOutOfTaskbar(platform) && typeof w.setSkipTaskbar === "function") {
    w.setSkipTaskbar(true);
  }
}

function keepOutOfTaskbar(w) {
  keepOutOfTaskbarForPlatform(w);
}

module.exports = {
  keepOutOfTaskbar,
  __test: {
    keepOutOfTaskbarForPlatform,
    shouldKeepOutOfTaskbar,
  },
};
