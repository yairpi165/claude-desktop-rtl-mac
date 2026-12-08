'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { startTap, createTurnWatcher } = require('../tap.js');
const { view } = require('../desktop.js');

const STARTER = 'local_00000000-0000-4000-8000-000000000001';
const LEAD = 'local_00000000-0000-4000-8000-000000000002';
const WORKER = 'local_00000000-0000-4000-8000-000000000003';
const CHILD = 'local_00000000-0000-4000-8000-000000000009';
const SECTION = 'cg-231341b0-eba8-462f-baf9-b69b5c76806f';

function fakeDesktop(overrides = {}) {
  const calls = [];
  const parents = new Map([[STARTER, null], [LEAD, null], [WORKER, LEAD], [CHILD, null]]);
  return {
    calls,
    parents,
    listSessions: async () => [...parents].map(([id, parentId]) => ({ id, title: id, state: 'idle', parentId })),
    sessionExists: async (id) => parents.has(id),
    callTool: async (server, tool, args, as) => {
      calls.push({ server, tool, args, as });
      if (overrides[tool]) return overrides[tool](args, as);
      return tool === 'start_session' ? `Started session ${CHILD} ("${args.title}"), a side session of ${as}.` : 'done';
    },
    setDisplayParent: async (id, parentId) => {
      calls.push({ setDisplayParent: id, parentId });
      if (overrides.setDisplayParent) overrides.setDisplayParent(id, parentId);
    },
    wake: async () => {},
  };
}

async function setup(desktop, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vela-bridge-'));
  const file = path.join(dir, 'vela-bridge.json');
  fs.writeFileSync(file, JSON.stringify({ port: 0, ...extra }));
  const server = startTap({ desktop, file, log: () => {} });
  await once(server, 'listening');
  const { token } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const call = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { server, call };
}

test('top-level start: start_session as the starter, detach to the top level, file into the section', async () => {
  const desktop = fakeDesktop();
  const { server, call } = await setup(desktop, { starter: STARTER });
  const result = await call('/v1/start', { title: 'Vela OSS Core lead 2', prompt: 'Lead Core.', section_id: SECTION, cwd: '/repo/packages/core' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.session_id, CHILD);
  assert.deepEqual(result.body.warnings, []);
  assert.deepEqual(desktop.calls.map((c) => [c.tool, c.as]), [['start_session', STARTER], ['detach_session', STARTER], ['move_sessions', CHILD]]);
  assert.equal(desktop.calls[0].args.cwd, '/repo/packages/core');
  assert.deepEqual(desktop.calls[1].args, { session_id: CHILD });
  assert.deepEqual(desktop.calls[2].args, { session_ids: [CHILD], section_id: SECTION });
  assert.equal(desktop.calls[2].server, 'ccd_sidebar');
  server.close();
});

test('top-level start: needs a starter and a title; a failed detach names the child; a failed section move is a warning', async () => {
  const noStarter = await setup(fakeDesktop());
  assert.equal((await noStarter.call('/v1/start', { title: 't', prompt: 'p' })).status, 400);
  noStarter.server.close();
  const desktop = fakeDesktop({
    detach_session: () => {
      throw Object.assign(new Error('A session that shares its parent’s checkout can’t be moved to top level.'), { status: 409 });
    },
  });
  const failing = await setup(desktop, { starter: STARTER });
  assert.equal((await failing.call('/v1/start', { title: '', prompt: 'p' })).status, 400);
  const detach = await failing.call('/v1/start', { title: 'Vela OSS Core lead 2', prompt: 'p' });
  assert.equal(detach.status, 409);
  assert.match(detach.body.error, new RegExp(`started ${CHILD} under ${STARTER}`));
  failing.server.close();
  const noWindow = await setup(fakeDesktop({ move_sessions: () => { throw new Error('The Claude window is not open.'); } }), { starter: STARTER });
  const filed = await noWindow.call('/v1/start', { title: 'Vela OSS Core lead 2', prompt: 'p', section_id: SECTION, via: LEAD });
  assert.equal(filed.status, 200);
  assert.match(filed.body.warnings[0], /not filed into section .*window/);
  noWindow.server.close();
});

test('reparent: nests (display parent), un-nests with null, refuses loops, unknown sessions and what Desktop refuses', async () => {
  const desktop = fakeDesktop();
  const { server, call } = await setup(desktop);
  assert.equal((await call('/v1/reparent', { session_id: CHILD, to_session_id: LEAD })).status, 200);
  assert.equal((await call('/v1/reparent', { session_id: CHILD, to_session_id: null })).status, 200);
  assert.deepEqual(desktop.calls, [{ setDisplayParent: CHILD, parentId: LEAD }, { setDisplayParent: CHILD, parentId: null }]);
  const loop = await call('/v1/reparent', { session_id: LEAD, to_session_id: WORKER });
  assert.equal(loop.status, 409);
  assert.match(loop.body.error, /loop/);
  assert.equal((await call('/v1/reparent', { session_id: LEAD, to_session_id: LEAD })).status, 409);
  assert.equal((await call('/v1/reparent', { session_id: 'local_nobody', to_session_id: LEAD })).status, 404);
  assert.equal((await call('/v1/reparent', { session_id: CHILD, to_session_id: 'local_nobody' })).status, 404);
  server.close();
  const refusing = fakeDesktop({ setDisplayParent: () => { throw new Error('Detach this session before you move it.'); } });
  const second = await setup(refusing);
  const refused = await second.call('/v1/reparent', { session_id: WORKER, to_session_id: CHILD });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Detach this session/);
  second.server.close();
});

test('section: Desktop\'s move_sessions as the first session; bad input and a closed window are clear errors', async () => {
  const desktop = fakeDesktop();
  const { server, call } = await setup(desktop);
  assert.equal((await call('/v1/section', { session_ids: [LEAD, CHILD], section_id: SECTION })).status, 200);
  assert.deepEqual(desktop.calls[0], { server: 'ccd_sidebar', tool: 'move_sessions', args: { session_ids: [LEAD, CHILD], section_id: SECTION }, as: LEAD });
  assert.equal((await call('/v1/section', { session_ids: [], section_id: SECTION })).status, 400);
  assert.equal((await call('/v1/section', { session_ids: [LEAD] })).status, 400);
  server.close();
  const closed = await setup(fakeDesktop({ move_sessions: () => { throw new Error('No window'); } }));
  const result = await closed.call('/v1/section', { session_ids: [LEAD], section_id: SECTION });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /needs the Claude window open/);
  closed.server.close();
});

test('turn watcher: a top-level "Vela OSS " session that ends a turn sends its report once, with a stable request id; retries reuse it', async () => {
  const received = [];
  let fail = 1;
  const hook = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (fail > 0) {
        fail -= 1;
        response.statusCode = 500;
        return response.end('{}');
      }
      received.push({ id: request.headers['x-request-id'], body: JSON.parse(body) });
      response.end('{}');
    });
  });
  hook.listen(0, '127.0.0.1');
  await once(hook, 'listening');
  const states = (running) => [
    { id: LEAD, title: 'Vela OSS Core lead 1', state: running ? 'running' : 'idle', parentId: null, running, lastActivityAt: running ? null : '2026-12-08T09:00:00.000Z', lastTurnReport: 'PR 48 open, CI green', lastTurnStopped: false },
    { id: WORKER, title: 'Vela OSS Core dev 1', state: 'idle', parentId: LEAD, running: false, lastActivityAt: null, lastTurnReport: 'x', lastTurnStopped: false },
    { id: CHILD, title: 'Notes', state: 'idle', parentId: null, running: false, lastActivityAt: null, lastTurnReport: 'y', lastTurnStopped: false },
  ];
  let now = states(true);
  now[1] = { ...now[1], running: true };
  now[2] = { ...now[2], running: true };
  const desktop = { turnStates: async () => now };
  const config = { ceo: { url: `http://127.0.0.1:${hook.address().port}/p/vela-lab/webhooks/vela-ceo`, secret: 's' } };
  const watcher = createTurnWatcher({ desktop, getConfig: () => config });
  await watcher.tick(); // first tick records only
  now = states(false);
  await watcher.tick(); // post fails once (500), stays pending
  assert.equal(received.length, 0);
  now = states(false);
  await watcher.tick(); // retried with the same id
  await watcher.tick();
  assert.equal(received.length, 1);
  assert.equal(received[0].body.from, 'Vela OSS Core lead 1');
  assert.equal(received[0].body.text, 'PR 48 open, CI green');
  assert.equal(received[0].body.event_type, 'vela_desktop_message');
  assert.equal(received[0].body.kind, 'turn_end');
  assert.match(received[0].id, /^[0-9a-f]{32}$/);
  hook.close();
});

test('turn watcher: nothing is sent without a CEO channel or with watch off', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true };
  };
  let running = true;
  const desktop = { turnStates: async () => [{ id: LEAD, title: 'Vela OSS Core lead 1', state: running ? 'running' : 'idle', parentId: null, running, lastActivityAt: 'x', lastTurnReport: 'r', lastTurnStopped: false }] };
  for (const config of [{}, { ceo: { url: 'http://127.0.0.1:9/x', secret: 's', watch: false } }]) {
    running = true;
    const watcher = createTurnWatcher({ desktop, getConfig: () => config, fetchImpl });
    await watcher.tick();
    running = false;
    await watcher.tick();
  }
  assert.equal(calls, 0);
});

test('a display parent ("Nest under") wins over the spawn parent in the session list', () => {
  assert.equal(view({ sessionId: CHILD, displayParentSessionId: LEAD, spawnedFrom: { sessionId: STARTER } }).parentId, LEAD);
  assert.equal(view({ sessionId: CHILD, spawnedFrom: { sessionId: STARTER } }).parentId, STARTER);
  assert.equal(view({ sessionId: CHILD, spawnedFrom: { sessionId: STARTER }, lineageDetached: true }).parentId, null);
});
