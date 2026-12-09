'use strict';
const os = require('node:os');
const path = require('node:path');

/** The bridge config the tap writes (port + token, mode 0600). */
function configPath(env = process.env) {
  return env.VELA_BRIDGE_CONFIG || path.join(os.homedir(), 'Library/Application Support/Claude/vela-bridge.json');
}

/** Defaults of the compiled install paths: the same ones the vela-oss hooks use. */
function defaultInstallPaths(home = os.homedir()) {
  return {
    node: path.join(home, '.local', 'bin', 'node'),
    gateDir: path.join(home, 'Documents', 'GitHub', 'vela-oss-gate'),
    registry: path.join(home, '.vela', 'registry.json'),
  };
}

/** The gate command: the vela-oss launcher as a PreToolUse/PostToolUse hook. */
function gateCommand({ node, gateDir }) {
  return [node, path.join(gateDir, 'tooling', 'runtime', 'launcher.ts'), 'hook'];
}

/**
 * The gate command and registry path of the installed build. `install-paths.js` is generated into the build by
 * the install (write-install-paths.js: VELA_NODE, VELA_GATE_DIR, VELA_STATE_DIR at that moment). The live config
 * never supplies them: it is a file any session can write. A missing or unusable file (an old install) gives the
 * defaults, never a config value. Returns {node, gateDir, registry, gate}.
 */
function compiledPaths(load = () => require('./install-paths.js'), home = os.homedir()) {
  const out = defaultInstallPaths(home);
  let compiled = null;
  try {
    compiled = load();
  } catch {
    compiled = null;
  }
  if (compiled && typeof compiled === 'object') {
    for (const key of Object.keys(out)) {
      if (typeof compiled[key] === 'string' && path.isAbsolute(compiled[key])) out[key] = compiled[key];
    }
  }
  return { ...out, gate: gateCommand(out) };
}

module.exports = { configPath, defaultInstallPaths, gateCommand, compiledPaths };
