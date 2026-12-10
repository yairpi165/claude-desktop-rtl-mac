'use strict';
// Runs the install shell steps for real against a sample build: vela-bridge.sh's apply_vela_bridge on sample
// chunks (a broken grep or glob ended patch.sh --install silently on 2026-12-09, 14df4f5), and patch.sh's
// error trap, which names the step and the command that failed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const MARKER = 'vela bridge loader (local patch)';
const MANAGER_CHUNK = [
  '"use strict";',
  'const manager={sendMessage(){},spawnedFrom:null,lastActivityAt:null,isArchived:false,isRunning:false,updateSession(){}};',
  'exports.claudeCodeSessionManager=manager;',
  '/* start_session typed-turn guard disabled (local patch) */',
  '/* side-session wake cap raised (local patch) */',
  '',
].join('\n');
const SERVER_CHUNK = '"use strict";const texts=["Starting sessions is not enabled here.","unreadRefusals","sessionInReachOf"];\n';

/** A temp build dir with the sample chunks, plus an isolated gate, state and home. */
function sampleBuild({ manager = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vela-bridge-sh-'));
  const build = path.join(root, 'build');
  fs.mkdirSync(build);
  if (manager) fs.writeFileSync(path.join(build, 'index.chunk-Mgr1.js'), MANAGER_CHUNK);
  fs.writeFileSync(path.join(build, 'index.chunk-Srv2.js'), SERVER_CHUNK);
  const env = {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: root,
    VELA_NODE: process.execPath,
    VELA_GATE_DIR: path.join(root, 'gate'),
    VELA_STATE_DIR: path.join(root, 'state'),
  };
  return { root, build, env };
}

/** Sources vela-bridge.sh the way patch.sh does (set -euo pipefail, SCRIPT_DIR) and runs apply_vela_bridge; stdin is empty. */
function applyBridge(build, env) {
  const script = 'set -euo pipefail; SCRIPT_DIR="$1"; source "$1/vela-bridge.sh"; apply_vela_bridge "$2"';
  return spawnSync('/bin/bash', ['-c', script, 'test', REPO, build], { env, input: '', encoding: 'utf8', timeout: 30_000 });
}

const count = (text, needle) => text.split(needle).length - 1;

test('vela-bridge.sh adds one loader line to the manager chunk of a sample build and copies the bridge files', () => {
  const { build, env } = sampleBuild();
  const run = applyBridge(build, env);
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /\[\+\] Vela bridge loader in index\.chunk-Mgr1\.js/);
  const chunk = fs.readFileSync(path.join(build, 'index.chunk-Mgr1.js'), 'utf8');
  assert.equal(count(chunk, MARKER), 1);
  assert.ok(chunk.startsWith(MANAGER_CHUNK), 'the chunk keeps its code and gets the loader appended');
  assert.match(chunk, /require\("\.\/vela-bridge\/boot\.js"\)\(__dirname\)/);
  assert.equal(fs.readFileSync(path.join(build, 'index.chunk-Srv2.js'), 'utf8'), SERVER_CHUNK, 'other chunks are untouched');
  for (const file of ['boot.js', 'tap.js', 'desktop.js', 'paths.js', 'inbound.js', 'permissions.js', 'approval-pin.js', 'install-paths.js']) {
    assert.ok(fs.existsSync(path.join(build, 'vela-bridge', file)), `${file} is in the build`);
  }
  const paths = require(path.join(build, 'vela-bridge', 'install-paths.js'));
  assert.equal(paths.node, process.execPath);
  assert.equal(paths.gateDir, env.VELA_GATE_DIR);
});

test('vela-bridge.sh is idempotent: a second run keeps exactly one loader line', () => {
  const { build, env } = sampleBuild();
  assert.equal(applyBridge(build, env).status, 0);
  const again = applyBridge(build, env);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(count(fs.readFileSync(path.join(build, 'index.chunk-Mgr1.js'), 'utf8'), MARKER), 1);
});

test('vela-bridge.sh stops with a named reason when the build has no manager chunk', () => {
  const { build, env } = sampleBuild({ manager: false });
  const run = applyBridge(build, env);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /exactly one chunk exporting claudeCodeSessionManager \(found 0\)/);
  assert.match(run.stderr, /\[X\] Vela bridge: build check failed/);
});

/** Sources patch.sh (its main does not run when sourced) and runs `body` in that shell. */
function inPatchShell(body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-sh-'));
  const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: root };
  return spawnSync('/bin/bash', ['-c', `source "$1/patch.sh"; ${body}`, 'test', REPO], { env, input: '', encoding: 'utf8', timeout: 30_000 });
}

test('patch.sh, when sourced, defines its steps and runs nothing', () => {
  const run = inPatchShell('type install_patch >/dev/null; echo sourced-ok');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'sourced-ok');
});

test('patch.sh names the step, line and command when a command fails under set -e (no silent exit)', () => {
  const run = inPatchShell('step "Repacking app.asar..."; ls /nonexistent-vela-path; echo not-reached');
  assert.notEqual(run.status, 0);
  assert.doesNotMatch(run.stdout, /not-reached/);
  assert.match(run.stderr, /patch\.sh failed \(exit \d+\) in step "Repacking app\.asar\.\.\." at .*line \d+: ls \/nonexistent-vela-path/);
});

test('patch.sh names the failing step inside a function and a failed command substitution once', () => {
  const run = inPatchShell('pick() { local t; t=$(grep -lF nothing /nonexistent-vela-dir/*.js | head -1); echo "$t"; }; CURRENT_STEP="Vela bridge"; pick; echo not-reached');
  assert.notEqual(run.status, 0);
  assert.doesNotMatch(run.stdout, /not-reached/);
  assert.equal(count(run.stderr, 'patch.sh failed'), 1, run.stderr);
  assert.match(run.stderr, /in step "Vela bridge" at .*: t=\$\(grep -lF nothing/);
});
