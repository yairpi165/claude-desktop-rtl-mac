'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDesktopAdapter, findServer, resultText } = require('../desktop.js');

const PARENT = 'local_00000000-0000-4000-8000-000000000001';
const CHILD = 'local_00000000-0000-4000-8000-000000000002';

test('findServer calls only sync factories whose source matches, and checks serverName', () => {
  let asyncCalled = false;
  const mod = {
    view: function sx() { return { serverName: 'ccd_view', handleToolCall() {}, note: 'sessionInReachOf' }; },
    mgmt: function Km() { return { serverName: 'ccd_session_mgmt', handleToolCall() {}, note: 'sessionInReachOf' }; },
    handler: async function Am() { asyncCalled = true; return 'sessionInReachOf'; },
    data: { serverName: 'ccd_session_mgmt' },
  };
  assert.equal(findServer(mod, 'ccd_session_mgmt', ['sessionInReachOf']).serverName, 'ccd_session_mgmt');
  assert.equal(asyncCalled, false);
  assert.equal(findServer(mod, 'ccd_session', ['unreadRefusals']), undefined);
});

test('resultText reads MCP results and errors', () => {
  assert.deepEqual(resultText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), { text: 'a\nb', isError: false });
  assert.deepEqual(resultText({ content: [{ type: 'text', text: 'no' }], isError: true }), { text: 'no', isError: true });
});

test('adapter finds manager and servers in chunk files and runs tools as the manager', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-'));
  const calls = [];
  const sessions = new Map([
    [PARENT, { sessionId: PARENT, title: 'Vela OSS CEO desk 1', isRunning: false, isArchived: false, permissionMode: 'auto', lastActivityAt: 1765108800000 }],
    [CHILD, { sessionId: CHILD, title: 'Vela OSS Core lead 1', isRunning: true, isArchived: false, spawnedFrom: { sessionId: PARENT } }],
  ]);
  const manager = { sessions, sendMessage: async (...args) => { calls.push(['send', ...args]); return { delivered: true }; } };
  const sessionServer = { serverName: 'ccd_session', handleToolCall: async (name, args, ctx) => { calls.push(['tool', name, args, ctx.sessionId, ctx.getSdkPermissionMode()]); return { content: [{ type: 'text', text: `started ${CHILD}` }] }; } };
  const mgmtServer = { serverName: 'ccd_session_mgmt', handleToolCall: async () => ({ content: [{ type: 'text', text: 'Refusing' }], isError: true }) };
  fs.writeFileSync(path.join(dir, 'index.chunk-A.js'), '/* exports.claudeCodeSessionManager= */');
  fs.writeFileSync(path.join(dir, 'index.chunk-B.js'), '/* Starting sessions is not enabled here. */');
  const fakeRequire = (file) =>
    file.endsWith('A.js')
      ? { claudeCodeSessionManager: manager }
      : { l: function iT() { void 'unreadRefusals start_session'; return sessionServer; }, fr: function Km() { void 'sessionInReachOf'; return mgmtServer; } };
  const desktop = createDesktopAdapter({ buildDir: dir, requireImpl: fakeRequire });
  const list = await desktop.listSessions();
  assert.deepEqual(list.map((s) => [s.id, s.state, s.parentId]), [[PARENT, 'idle', null], [CHILD, 'running', PARENT]]);
  assert.equal(list[0].lastActivityAt, '2025-12-07T12:00:00.000Z');
  assert.equal(await desktop.callTool('ccd_session', 'start_session', { title: 't' }, PARENT), `started ${CHILD}`);
  assert.deepEqual(calls[0], ['tool', 'start_session', { title: 't' }, PARENT, 'auto']);
  await assert.rejects(desktop.callTool('ccd_session_mgmt', 'stop_session', {}, PARENT), (error) => error.status === 409 && /Refusing/.test(error.message));
  await desktop.wake(CHILD, 'go');
  assert.equal(calls[1][1], CHILD);
  assert.deepEqual(calls[1][4].origin, { kind: 'auto-continuation' });
});

test('adapter says clearly when the internals are missing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-'));
  fs.writeFileSync(path.join(dir, 'index.chunk-A.js'), '');
  await assert.rejects(createDesktopAdapter({ buildDir: dir, requireImpl: () => ({}) }).listSessions(), /internals not found: session manager, ccd_session, ccd_session_mgmt/);
});

test('adapter finds the 19.x ccd_session wrapper (no "unreadRefusals" in its source)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-'));
  const sessionServer = { serverName: 'ccd_session', handleToolCall: async () => ({ content: [{ type: 'text', text: 'ok' }] }) };
  const mgmtServer = { serverName: 'ccd_session_mgmt', handleToolCall: async () => ({ content: [] }) };
  fs.writeFileSync(path.join(dir, 'index.chunk-A.js'), '/* exports.claudeCodeSessionManager= */');
  fs.writeFileSync(path.join(dir, 'index.chunk-B.js'), '/* Starting sessions is not enabled here. */');
  const fakeRequire = (file) =>
    file.endsWith('A.js')
      ? { claudeCodeSessionManager: { sessions: new Map() } }
      : {
          other: function Xx() { void 'start_session'; return { serverName: 'ccd_view', handleToolCall() {} }; },
          O: function Ov() { void 'e==="start_session" handleToolCall:async'; return sessionServer; },
          fr: function Km() { void 'sessionInReachOf'; return mgmtServer; },
        };
  const desktop = createDesktopAdapter({ buildDir: dir, requireImpl: fakeRequire });
  assert.equal(await desktop.callTool('ccd_session', 'start_session', {}, PARENT), 'ok');
});
