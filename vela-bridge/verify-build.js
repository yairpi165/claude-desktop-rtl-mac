#!/usr/bin/env node
'use strict';
// Patch-time check that this Claude Desktop build still has what desktop.js finds at runtime.
// Usage: node vela-bridge/verify-build.js <.vite/build dir>   (exit 1 with the missing items)
const fs = require('node:fs');
const path = require('node:path');

const buildDir = process.argv[2];
const files = fs.readdirSync(buildDir).filter((n) => /^index\.chunk-.*\.js$/.test(n));
const read = (n) => fs.readFileSync(path.join(buildDir, n), 'utf8');
const missing = [];
const managerChunks = files.filter((n) => read(n).includes('exports.claudeCodeSessionManager='));
if (managerChunks.length !== 1) missing.push(`exactly one chunk exporting claudeCodeSessionManager (found ${managerChunks.length})`);
const serverChunks = files.filter((n) => {
  const s = read(n);
  // "unreadRefusals" (18.x) is gone in 19.x, where the ccd_session factory is a wrapper that names start_session.
  return s.includes('Starting sessions is not enabled here.') && s.includes('sessionInReachOf')
    && (s.includes('unreadRefusals') || s.includes('"start_session"'));
});
if (serverChunks.length === 0) missing.push('the chunk with the ccd_session / ccd_session_mgmt servers');
const all = files.map(read).join('\n');
for (const marker of ['start_session typed-turn guard disabled (local patch)', 'side-session wake cap raised (local patch)']) {
  if (!all.includes(marker)) missing.push(`session patch "${marker}" (run the session patches first)`);
}
// Optional features (the bridge refuses them clearly at runtime when missing): warn, never fail.
for (const [what, probe] of [['Nest under (setDisplayParent)', 'setDisplayParent('], ['sidebar tools (ccd_sidebar)', '"ccd_sidebar"'], ['session patch 22 (LocalSessions start capture)', 'LocalSessions start captured for the Vela bridge (local patch)'], ['transcript id (cliSessionId)', 'cliSessionId']]) {
  if (!all.includes(probe)) console.warn(`  [!] Vela bridge: ${what} not found in this build; that route will refuse`);
}
for (const method of ['sendMessage(', 'spawnedFrom', 'lastActivityAt', 'isArchived', 'isRunning', 'updateSession(']) {
  if (!read(managerChunks[0] || files[0]).includes(method)) missing.push(`session manager field/method ${method}`);
}
if (missing.length > 0) {
  console.error(`vela-bridge: this Claude Desktop build is missing:\n  - ${missing.join('\n  - ')}`);
  process.exit(1);
}
console.log(`vela-bridge: build ok (manager in ${managerChunks[0]}, servers in ${serverChunks.join(', ')})`);
