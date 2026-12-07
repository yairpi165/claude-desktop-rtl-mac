'use strict';
// Loaded by one line appended to the Desktop chunk that owns the session manager (vela-bridge.sh).
// Starts the tap once, in the main process, after the app is ready. Never throws into the app.
const { startTap } = require('./tap.js');
const { createDesktopAdapter } = require('./desktop.js');

module.exports = function boot(buildDir) {
  try {
    if (global.__velaBridgeStarted || process.env.VELA_BRIDGE_DISABLE === '1') return;
    if (process.type !== undefined && process.type !== 'browser') return;
    global.__velaBridgeStarted = true;
    const { app } = require('electron');
    app
      .whenReady()
      .then(() => {
        setTimeout(() => {
          try {
            const desktop = createDesktopAdapter({ buildDir });
            startTap({ desktop });
          } catch (error) {
            console.error('[vela-bridge] not started:', error);
          }
        }, 3000);
      })
      .catch((error) => console.error('[vela-bridge] not started:', error));
  } catch (error) {
    console.error('[vela-bridge] not started:', error);
  }
};
