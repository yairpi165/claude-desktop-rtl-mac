'use strict';
const os = require('node:os');
const path = require('node:path');

/** The bridge config the tap writes (port + token, mode 0600). */
function configPath(env = process.env) {
  return env.VELA_BRIDGE_CONFIG || path.join(os.homedir(), 'Library/Application Support/Claude/vela-bridge.json');
}

module.exports = { configPath };
