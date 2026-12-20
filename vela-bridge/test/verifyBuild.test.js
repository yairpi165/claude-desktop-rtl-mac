'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'verify-build.js');
const MANAGER = 'exports.claudeCodeSessionManager=x;sendMessage(spawnedFrom lastActivityAt isArchived isRunning updateSession(\n'
  + '/*start_session typed-turn guard disabled (local patch)*//*side-session wake cap raised (local patch)*/';

function run(serverChunk) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-'));
  fs.writeFileSync(path.join(dir, 'index.chunk-Mgr.js'), MANAGER);
  fs.writeFileSync(path.join(dir, 'index.chunk-Srv.js'), serverChunk);
  return spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
}

test('verify-build accepts the 18.x server chunk ("unreadRefusals")', () => {
  const r = run('"Starting sessions is not enabled here." unreadRefusals sessionInReachOf');
  assert.equal(r.status, 0, r.stderr);
});

test('verify-build accepts the 19.x server chunk (no "unreadRefusals", names "start_session")', () => {
  const r = run('"Starting sessions is not enabled here." sessionInReachOf e==="start_session"');
  assert.equal(r.status, 0, r.stderr);
});

test('verify-build refuses a server chunk with neither', () => {
  const r = run('"Starting sessions is not enabled here." sessionInReachOf');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ccd_session \/ ccd_session_mgmt servers/);
});
