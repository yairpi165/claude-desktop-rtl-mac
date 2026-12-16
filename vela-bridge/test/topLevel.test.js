'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { startTap, createTurnWatcher, ceoLineage, ceoDirectReports } = require('../tap.js');
const { view } = require('../desktop.js');
const { compiledPaths } = require('../paths.js');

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
    listSessions: async () => [...parents].map(([id, parentId]) => ({ id, title: id, state: 'idle', parentId, lineageParentId: parentId, displayParentId: null })),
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
  // `extra.gate` stands for the gate command compiled into the build; the config cannot supply it.
  const { gate = null, ...config } = extra;
  fs.writeFileSync(file, JSON.stringify({ port: 0, ...config }));
  const server = startTap({ desktop, file, log: () => {}, stateDir: path.dirname(file), paths: { ...compiledPaths(), gate } });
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
  assert.equal(detach.body.session_id, CHILD, 'the caller gets the id, so a retry does not open a duplicate');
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
  assert.equal((await call('/v1/reparent', { session_id: CHILD })).status, 400, 'to_session_id must be given (null un-nests)');
  const side = await call('/v1/reparent', { session_id: WORKER, to_session_id: null });
  assert.equal(side.status, 409, 'a side session is detached by its parent, not un-nested');
  assert.match(side.body.error, /side session of/);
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
  assert.match(result.body.error, /Desktop did not move it: No window.*window open/);
  closed.server.close();
});

test('turn watcher: a top-level session in the CEO lineage that ends a turn sends its transcript report once; side sessions and others are skipped; retries keep the id', async () => {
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
  const row = (id, title, lineageParentId, activity, running = false) => ({ id, title, state: running ? 'running' : 'idle', lineageParentId, running, activity, lastTurnStopped: false });
  let now = [row(LEAD, 'Vela OSS Core lead 1', null, 1), row(WORKER, 'Vela OSS Core dev 1', LEAD, 1), row(CHILD, 'Notes', null, 1)];
  let leadReport = 'PR 48 open, CI green';
  const desktop = { turnStates: async () => now, turnReport: async (id) => (id === LEAD ? leadReport : 'other') };
  const config = { ceo: { url: `http://127.0.0.1:${hook.address().port}/p/vela-lab/webhooks/vela-ceo`, secret: 's', callerId: 'hermes:vela-lab' } };
  const registry = { version: 1, sessions: [{ id: 'hermes:vela-lab', kind: 'ceo', parentId: '', state: 'open' }, { id: LEAD, kind: 'permanent', parentId: 'hermes:vela-lab', state: 'open' }, { id: WORKER, kind: 'worker', parentId: LEAD, state: 'open' }] };
  const watcher = createTurnWatcher({ desktop, getConfig: () => config, readRegistry: () => registry });
  await watcher.tick(); // seeds
  now = [row(LEAD, 'Vela OSS Core lead 1', null, 2), row(WORKER, 'Vela OSS Core dev 1', LEAD, 2), row(CHILD, 'Notes', null, 2)];
  await watcher.tick(); // a short turn ended between ticks (idle -> idle, new activity): settling
  assert.equal(received.length, 0);
  await watcher.tick(); // confirmed on the next read; first post fails
  assert.equal(received.length, 0);
  await watcher.tick(); // retried with the same id
  await watcher.tick(); // nothing new
  assert.equal(received.length, 1);
  assert.equal(received[0].body.from, 'Vela OSS Core lead 1');
  assert.equal(received[0].body.text, 'PR 48 open, CI green');
  assert.equal(received[0].body.kind, 'turn_end');
  assert.match(received[0].id, /^[0-9a-f]{32}$/);
  leadReport = 'PR 48 merged';
  now = [row(LEAD, 'Vela OSS Core lead 1', null, 3, true)];
  await watcher.tick(); // running with a queued follow-up: not yet
  now = [row(LEAD, 'Vela OSS Core lead 1', null, 3)];
  await watcher.tick(); // idle now, activity 3 not handled yet: settling
  await watcher.tick(); // still idle with activity 3: sent
  assert.equal(received.length, 2);
  assert.equal(received[1].body.text, 'PR 48 merged');
  now = [row(LEAD, 'Vela OSS Core lead 1', null, 4)];
  await watcher.tick(); // the activity moved again with no new report
  await watcher.tick();
  assert.equal(received.length, 2, 'the same report is not relayed twice in a row');
  hook.close();
});

test('turn watcher: a new session whose first turn ends between two ticks is reported once; a session idle since before the start is only seeded', async () => {
  const sent = [];
  const hook = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      sent.push(JSON.parse(body));
      response.end('{}');
    });
  });
  hook.listen(0, '127.0.0.1');
  await once(hook, 'listening');
  const row = (id, title, activity) => ({ id, title, state: 'idle', lineageParentId: null, running: false, activity, lastTurnStopped: false });
  let now = [row(LEAD, 'Vela OSS Core lead 1', 500)];
  const desktop = { turnStates: async () => now, turnReport: async (id) => `report of ${id}` };
  const config = { ceo: { url: `http://127.0.0.1:${hook.address().port}/p/vela-lab/webhooks/vela-ceo`, secret: 's', callerId: 'hermes:vela-lab' } };
  const registry = { version: 1, sessions: [{ id: 'hermes:vela-lab', kind: 'ceo', parentId: '', state: 'open' }, { id: LEAD, kind: 'permanent', parentId: 'hermes:vela-lab', state: 'open' }, { id: WORKER, kind: 'worker', parentId: 'hermes:vela-lab', state: 'open' }, { id: CHILD, kind: 'worker', parentId: 'hermes:vela-lab', state: 'open' }] };
  const watcher = createTurnWatcher({ desktop, getConfig: () => config, readRegistry: () => registry, now: () => 1000 });
  await watcher.tick(); // LEAD idle since before the start: seeded, not sent
  assert.equal(sent.length, 0);
  now = [row(LEAD, 'Vela OSS Core lead 1', 500), row(WORKER, 'Vela OSS Probe 1', new Date(1500).toISOString()), row(CHILD, 'Vela OSS Probe 2', 900)];
  await watcher.tick(); // WORKER appeared and finished after the start (ISO activity): sent; CHILD's activity is older: seeded
  await watcher.tick(); // nothing new
  assert.deepEqual(sent.map((p) => p.from), ['Vela OSS Probe 1']);
  assert.equal(sent[0].text, `report of ${WORKER}`);
  hook.close();
});

test('turn watcher: the first successful read seeds every session, also when the CEO channel was switched on after the watcher started', async () => {
  const sent = [];
  const row = (id, title, activity) => ({ id, title, state: 'idle', lineageParentId: null, running: false, activity, lastTurnStopped: false });
  let clock = 1000;
  const now = [row(WORKER, 'Vela OSS Probe 1', 5000)];
  const desktop = { turnStates: async () => now, turnReport: async () => 'old turn' };
  let config = { ceo: { callerId: 'hermes:vela-lab', watch: false } };
  const registry = { version: 1, sessions: [{ id: 'hermes:vela-lab', kind: 'ceo', parentId: '', state: 'open' }, { id: WORKER, kind: 'worker', parentId: 'hermes:vela-lab', state: 'open' }] };
  const fetchImpl = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response('{}', { status: 200 });
  };
  const watcher = createTurnWatcher({ desktop, getConfig: () => config, readRegistry: () => registry, now: () => clock, fetchImpl });
  await watcher.tick(); // watch off: nothing read
  clock = 9000;
  config = { ceo: { callerId: 'hermes:vela-lab', url: 'http://127.0.0.1:1/p/vela-lab/webhooks/vela-ceo', secret: 's' } };
  await watcher.tick(); // first read: the turn at 5000 predates it and is only seeded
  await watcher.tick();
  assert.equal(sent.length, 0);
});

test('turn watcher: a wake that bumps an idle session before it runs does not resend its old report under a new key', async () => {
  const sent = [];
  const row = (activity, running = false) => ({ id: WORKER, title: 'Vela OSS Probe 1', state: running ? 'running' : 'idle', lineageParentId: null, running, activity, lastTurnStopped: false });
  let now = [row(1)];
  let report = 'question';
  const desktop = { turnStates: async () => now, turnReport: async () => report };
  const config = { ceo: { callerId: 'hermes:vela-lab', url: 'http://127.0.0.1:1/p/vela-lab/webhooks/vela-ceo', secret: 's' } };
  const registry = { version: 1, sessions: [{ id: 'hermes:vela-lab', kind: 'ceo', parentId: '', state: 'open' }, { id: WORKER, kind: 'worker', parentId: 'hermes:vela-lab', state: 'open' }] };
  const fetchImpl = async (_url, init) => {
    sent.push(JSON.parse(init.body).text);
    return new Response('{}', { status: 200 });
  };
  const watcher = createTurnWatcher({ desktop, getConfig: () => config, readRegistry: () => registry, fetchImpl });
  await watcher.tick(); // seeds
  now = [row(2)];
  await watcher.tick();
  await watcher.tick(); // the question turn: sent once
  now = [row(3)]; // the wake lands: activity bumped, not running yet
  await watcher.tick();
  now = [row(3, true)]; // now it runs
  await watcher.tick();
  report = 'answer';
  now = [row(4)];
  await watcher.tick();
  await watcher.tick();
  assert.deepEqual(sent, ['question', 'answer']);
});

test('ceoLineage: open entries whose parent chain reaches the CEO caller; never a CEO entry, a closed link or a loop', () => {
  const CEO = 'hermes:vela-lab';
  const entry = (id, parentId, kind = 'worker', state = 'open') => ({ id, parentId, kind, state });
  const registry = {
    version: 1,
    sessions: [
      entry(CEO, '', 'ceo'),
      entry('desk-ceo', '', 'ceo'),
      entry('lead', CEO, 'permanent'),
      entry('dev', 'lead'),
      entry('nested-ceo', CEO, 'ceo'),
      entry('other', 'desk-ceo'),
      entry('orphan', ''),
      entry('gone', CEO, 'worker', 'closed'),
      entry('under-gone', 'gone'),
      entry('loop-a', 'loop-b'),
      entry('loop-b', 'loop-a'),
    ],
  };
  assert.deepEqual([...ceoLineage(registry, CEO)].sort(), ['dev', 'lead']);
  assert.deepEqual([...ceoLineage(registry, 'desk-ceo')], ['other']);
  assert.deepEqual([...ceoLineage({}, CEO)], []);
  assert.deepEqual([...ceoLineage(null, CEO)], []);
});

test('turn watcher: the CEO itself, sessions outside its lineage, and every session without callerId or registry are never relayed', async () => {
  const received = [];
  const hook = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      received.push(JSON.parse(body));
      response.end('{}');
    });
  });
  hook.listen(0, '127.0.0.1');
  await once(hook, 'listening');
  const DESK_CEO = STARTER;
  const row = (id, title, activity) => ({ id, title, state: 'idle', lineageParentId: null, running: false, activity, lastTurnStopped: false });
  const rows = (activity) => [row(DESK_CEO, 'Vela OSS CEO 2', activity), row(LEAD, 'Vela OSS Builder Z 3', activity), row(CHILD, 'Vela OSS Core lead 1', activity)];
  let now = rows(1);
  const desktop = { turnStates: async () => now, turnReport: async (id) => `report of ${id}` };
  const url = `http://127.0.0.1:${hook.address().port}/x`;
  const registry = { version: 1, sessions: [{ id: DESK_CEO, kind: 'ceo', parentId: '', state: 'open' }, { id: 'hermes:vela-lab', kind: 'ceo', parentId: '', state: 'open' }, { id: LEAD, kind: 'worker', parentId: 'hermes:vela-lab', state: 'open' }, { id: CHILD, kind: 'permanent', parentId: DESK_CEO, state: 'open' }] };
  const logs = [];
  const run = async (config, readRegistry) => {
    const watcher = createTurnWatcher({ desktop, getConfig: () => config, readRegistry, log: (line) => logs.push(line) });
    now = rows(1);
    await watcher.tick();
    now = rows(2);
    await watcher.tick(); // idle with new activity: settling
    await watcher.tick(); // same on the next read: a turn end
  };
  await run({ ceo: { url, secret: 's', callerId: 'hermes:vela-lab' } }, () => registry);
  assert.deepEqual(received.map((r) => r.from), ['Vela OSS Builder Z 3'], 'only the Hermes CEO lineage: not CEO 2, not CEO 2 reports');
  await run({ ceo: { url, secret: 's' } }, () => registry);
  await run({ ceo: { url, secret: 's', callerId: 'hermes:vela-lab' } }, () => { throw new Error('ENOENT'); });
  assert.equal(received.length, 1);
  assert.ok(logs.some((line) => /no ceo\.callerId/.test(line)));
  assert.ok(logs.some((line) => /registry unreadable \(ENOENT\)/.test(line)));
  await run({ ceo: { url, secret: 's', callerId: 'hermes:vela-lab', watchTitlePrefix: 'Vela OSS Core ' } }, () => registry);
  assert.equal(received.length, 1, 'an explicit title prefix still narrows the lineage');
  hook.close();
});

/** Runs a watcher over rows that all end one turn (seed, settle, confirm) and returns what reached the CEO hook. */
async function relayedAfterOneTurn(rowsAt, registry, config = {}) {
  const received = [];
  const hook = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      received.push(JSON.parse(body));
      response.end('{}');
    });
  });
  hook.listen(0, '127.0.0.1');
  await once(hook, 'listening');
  let now = rowsAt(1);
  const logs = [];
  const desktop = { turnStates: async () => now, turnReport: async (id) => `report of ${id}` };
  const ceo = { url: `http://127.0.0.1:${hook.address().port}/x`, secret: 's', callerId: 'hermes:oss-ceo', ...config };
  const watcher = createTurnWatcher({ desktop, getConfig: () => ({ ceo }), readRegistry: () => registry, log: (line) => logs.push(line) });
  try {
    await watcher.tick(); // seeds
    now = rowsAt(2);
    await watcher.tick(); // idle with new activity: settling
    await watcher.tick(); // same on the next read: a turn end
  } finally {
    hook.close();
  }
  return { from: received.map((r) => r.from), logs };
}

test('turn watcher: a worker detached and nested under a CEO report is not relayed; the report itself still is', async () => {
  // Dev tooling dev 39/40, 2026-12-16: detached from a closed lead (no Desktop spawn parent any more), nested
  // under the new lead; the registry names the lead as its parent, so the lead (not the CEO) gets its reports.
  const row = (id, title, activity) => ({ id, title, state: 'idle', lineageParentId: null, running: false, activity, lastTurnStopped: false });
  const rows = (activity) => [row(LEAD, 'Vela OSS Dev tooling lead 16', activity), row(WORKER, 'Vela OSS Dev tooling dev 39', activity)];
  const registry = { version: 1, sessions: [
    { id: 'hermes:oss-ceo', kind: 'ceo', parentId: '', state: 'open' },
    { id: STARTER, kind: 'permanent', parentId: 'hermes:oss-ceo', state: 'closed', openedAt: '2026-12-15T09:54:06.166Z' },
    { id: LEAD, kind: 'permanent', parentId: 'hermes:oss-ceo', state: 'open', openedAt: '2026-12-16T10:14:48.596Z' },
    { id: WORKER, kind: 'worker', parentId: LEAD, state: 'open', openedAt: '2026-12-16T10:13:56.980Z' },
  ] };
  const { from, logs } = await relayedAfterOneTurn(rows, registry);
  assert.deepEqual(from, ['Vela OSS Dev tooling lead 16'], 'only the direct report');
  assert.ok(logs.some((line) => line === `turn end of ${WORKER}: not a direct report of hermes:oss-ceo (its manager gets its reports), not relayed`));
  assert.ok(!logs.some((line) => line.includes(`turn end of ${LEAD}: not a direct report`)));
});

test('turn watcher: the newest registry entry of a session decides (re-homed under a lead: not relayed)', async () => {
  const row = (id, title, activity) => ({ id, title, state: 'idle', lineageParentId: null, running: false, activity, lastTurnStopped: false });
  const rows = (activity) => [row(WORKER, 'Vela OSS Core dev 7', activity), row(CHILD, 'Vela OSS Core dev 8', activity)];
  const ceoEntry = { id: 'hermes:oss-ceo', kind: 'ceo', parentId: '', state: 'open' };
  const lead = { id: LEAD, kind: 'permanent', parentId: 'hermes:oss-ceo', state: 'open', openedAt: '2026-12-16T09:00:00.000Z' };
  // The launcher re-homes an entry in place (launcher.ts findLast + parentId); two open entries for one id come
  // from register + reopen. Defensive: the newest open entry decides, never the line order.
  // WORKER: an older open entry the CEO opened, a newer one under the lead (listed first: order does not decide).
  // CHILD: the other way round, re-homed from a lead to the CEO.
  const registry = { version: 1, sessions: [
    ceoEntry, lead,
    { id: WORKER, kind: 'worker', parentId: LEAD, state: 'open', openedAt: '2026-12-16T10:00:00.000Z' },
    { id: WORKER, kind: 'worker', parentId: 'hermes:oss-ceo', state: 'open', openedAt: '2026-12-16T08:00:00.000Z' },
    { id: CHILD, kind: 'worker', parentId: LEAD, state: 'open', openedAt: '2026-12-16T08:00:00.000Z' },
    { id: CHILD, kind: 'worker', parentId: 'hermes:oss-ceo', state: 'open', openedAt: '2026-12-16T10:00:00.000Z' },
  ] };
  assert.deepEqual([...ceoDirectReports(registry, 'hermes:oss-ceo')].sort(), [LEAD, CHILD].sort());
  const { from } = await relayedAfterOneTurn(rows, registry);
  assert.deepEqual(from, ['Vela OSS Core dev 8']);
  assert.deepEqual([...ceoDirectReports({ version: 1, sessions: [ceoEntry, { ...lead, state: 'closed' }] }, 'hermes:oss-ceo')], [], 'closed entries are not relayed (the repo spool covers a closed lead)');
  assert.deepEqual([...ceoDirectReports(undefined, 'hermes:oss-ceo')], []);
  // A CEO entry is never a direct report, even when its parent is the caller (a nested Desktop CEO).
  assert.deepEqual([...ceoDirectReports({ version: 1, sessions: [ceoEntry, { id: STARTER, kind: 'ceo', parentId: 'hermes:oss-ceo', state: 'open' }] }, 'hermes:oss-ceo')], []);
  // An equal openedAt: the later line wins; an entry without openedAt counts as the oldest.
  const tie = (first, second) => ({ version: 1, sessions: [ceoEntry, { id: WORKER, kind: 'worker', parentId: first, state: 'open', openedAt: '2026-12-16T10:00:00.000Z' }, { id: WORKER, kind: 'worker', parentId: second, state: 'open', openedAt: '2026-12-16T10:00:00.000Z' }] });
  assert.deepEqual([...ceoDirectReports(tie(LEAD, 'hermes:oss-ceo'), 'hermes:oss-ceo')], [WORKER]);
  assert.deepEqual([...ceoDirectReports(tie('hermes:oss-ceo', LEAD), 'hermes:oss-ceo')], []);
  const undated = { version: 1, sessions: [ceoEntry, { id: WORKER, kind: 'worker', parentId: LEAD, state: 'open', openedAt: '2026-12-16T10:00:00.000Z' }, { id: WORKER, kind: 'worker', parentId: 'hermes:oss-ceo', state: 'open' }] };
  assert.deepEqual([...ceoDirectReports(undated, 'hermes:oss-ceo')], [], 'no openedAt loses to a dated entry');
});

test('turn watcher: a direct report whose title lacks the prefix is still skipped', async () => {
  const row = (id, title, activity) => ({ id, title, state: 'idle', lineageParentId: null, running: false, activity, lastTurnStopped: false });
  const rows = (activity) => [row(LEAD, 'Notes for Yair', activity)];
  const registry = { version: 1, sessions: [{ id: 'hermes:oss-ceo', kind: 'ceo', parentId: '', state: 'open' }, { id: LEAD, kind: 'permanent', parentId: 'hermes:oss-ceo', state: 'open' }] };
  assert.deepEqual((await relayedAfterOneTurn(rows, registry, { watchTitlePrefix: 'Vela OSS ' })).from, []);
  assert.deepEqual((await relayedAfterOneTurn(rows, registry)).from, ['Notes for Yair'], 'no prefix configured: relayed');
});

test('turn watcher: reads nothing without a CEO channel or with watch off, and backs off when Desktop cannot be read', async () => {
  let reads = 0;
  const desktop = { turnStates: async () => { reads += 1; throw new Error('internals not found'); }, turnReport: async () => null };
  for (const config of [{}, { ceo: { url: 'http://127.0.0.1:9/x', secret: 's', watch: false } }]) {
    const watcher = createTurnWatcher({ desktop, getConfig: () => config });
    await watcher.tick();
  }
  assert.equal(reads, 0);
  const watcher = createTurnWatcher({ desktop, getConfig: () => ({ ceo: { url: 'http://127.0.0.1:9/x', secret: 's' } }) });
  await assert.rejects(watcher.tick(), /internals not found/);
  for (let i = 0; i < 12; i++) await watcher.tick();
  assert.equal(reads, 1, 'twelve ticks (a minute) skipped after a failed read');
});

test('lastAssistantText reads the last assistant text of a transcript tail', () => {
  const { lastAssistantText } = require('../desktop.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-'));
  const file = path.join(dir, 't.jsonl');
  const lines = [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'old' }] } },
    { type: 'user', message: { content: 'hi' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'דוח: PR 48 ירוק' }, { type: 'text', text: 'done' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result' }] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n{broken');
  assert.equal(lastAssistantText(file), 'דוח: PR 48 ירוק\ndone');
  assert.equal(lastAssistantText(path.join(dir, 'missing.jsonl')), null);
});

test('a display parent ("Nest under") wins over the spawn parent in the session list', () => {
  assert.equal(view({ sessionId: CHILD, displayParentSessionId: LEAD, spawnedFrom: { sessionId: STARTER } }).parentId, LEAD);
  assert.equal(view({ sessionId: CHILD, spawnedFrom: { sessionId: STARTER } }).parentId, STARTER);
  assert.equal(view({ sessionId: CHILD, spawnedFrom: { sessionId: STARTER }, lineageDetached: true }).parentId, null);
});

function gateScript(dir, denyTitle) {
  const log = path.join(dir, 'gate.log');
  const gate = path.join(dir, 'gate.js');
  fs.writeFileSync(
    gate,
    `const fs=require('fs');const i=JSON.parse(fs.readFileSync(0,'utf8'));fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(i)+'\\n');
     if(i.hook_event_name==='PreToolUse'){ if(i.tool_input.title===${JSON.stringify(denyTitle)}) console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:'deny',permissionDecisionReason:'cap 8'}}));
       else console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:'allow',updatedInput:{...i.tool_input,title:'Vela OSS Core lead 1',prompt:i.tool_input.prompt+' REPORT'}}})); } else console.log('{}');`,
  );
  return { gate, log };
}

test('direct top-level start: launcher gate as the CEO caller, the sidebar start, the launcher title, then the section', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const { gate, log } = gateScript(dir, 'Vela OSS Core lead 9');
  const desktop = fakeDesktop();
  desktop.startTopLevel = async (args) => {
    desktop.calls.push({ startTopLevel: args });
    return CHILD;
  };
  desktop.setTitle = async (id, title) => desktop.calls.push({ setTitle: id, title });
  const { server, call } = await setup(desktop, { gate: [process.execPath, gate], ceo: { callerId: 'hermes:vela-ceo' } });
  const ok = await call('/v1/start', { title: 'Vela OSS Core lead x', prompt: 'Lead Core.', cwd: '/repo/packages/core', section_id: SECTION, model: 'claude-opus-5-5', effort: 'medium' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.path, 'direct');
  assert.equal(ok.body.session_id, CHILD);
  assert.deepEqual(desktop.calls[0], { startTopLevel: { cwd: '/repo/packages/core', message: 'Lead Core. REPORT', model: 'claude-opus-5-5', effort: 'medium' } });
  assert.deepEqual(desktop.calls[1], { setTitle: CHILD, title: 'Vela OSS Core lead 1' });
  assert.equal(desktop.calls[2].tool, 'move_sessions');
  const denied = await call('/v1/start', { title: 'Vela OSS Core lead 9', prompt: 'x' });
  assert.equal(denied.status, 403);
  assert.match(denied.body.error, /cap 8/);
  assert.equal(desktop.calls.length, 3, 'a refused start never reaches Desktop');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const events = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(events.every((e) => e.vela_caller_id === 'hermes:vela-ceo' && e.tool_name === 'mcp__ccd_session__start_session'));
  // The launcher judges the folder and the model (P1.5): the gate sees all three, as the --as and --via paths already send them.
  const pre = events.find((e) => e.hook_event_name === 'PreToolUse' && e.tool_input.title === 'Vela OSS Core lead x');
  assert.deepEqual([pre.tool_input.cwd, pre.tool_input.model, pre.tool_input.effort], ['/repo/packages/core', 'claude-opus-5-5', 'medium']);
  assert.equal(events.find((e) => e.hook_event_name === 'PreToolUse' && e.tool_input.title === 'Vela OSS Core lead 9').tool_input.model, undefined, 'no model sent = none in the gate input');
  const post = events.find((e) => e.hook_event_name === 'PostToolUse');
  assert.match(post.tool_response, new RegExp(CHILD));
  server.close();
});

test('direct start without the capture: falls back to the starter when one is set, else a clear 503', async () => {
  const noCapture = async () => {
    throw Object.assign(new Error('session patch 22 (LocalSessions start capture) is not in this build'), { status: 503, noCapture: true });
  };
  const withStarter = fakeDesktop();
  withStarter.startTopLevel = noCapture;
  withStarter.setTitle = async () => {};
  const a = await setup(withStarter, { starter: STARTER, ceo: { callerId: 'hermes:vela-ceo' } });
  const fell = await a.call('/v1/start', { title: 'Vela OSS Core lead 2', prompt: 'p' });
  assert.equal(fell.status, 403); // the gate would judge the starter, not the CEO: a scoped caller may not fall back to it
  assert.match(fell.body.error, /start via the starter refused/);
  a.server.close();
  const unscoped = fakeDesktop();
  unscoped.setTitle = async () => {};
  const u = await setup(unscoped, { starter: STARTER });
  const viaStarter = await u.call('/v1/start', { title: 'Vela OSS Core lead 2', prompt: 'p' });
  assert.equal(viaStarter.status, 200); // no ceo.callerId: no CEO uses the bridge, the starter path is unchanged
  assert.equal(viaStarter.body.path, 'starter');
  u.server.close();
  const alone = fakeDesktop();
  alone.startTopLevel = noCapture;
  alone.setTitle = async () => {};
  const b = await setup(alone, { ceo: { callerId: 'hermes:vela-ceo' } });
  const failed = await b.call('/v1/start', { title: 'Vela OSS Core lead 2', prompt: 'p' });
  assert.equal(failed.status, 503);
  assert.match(failed.body.error, /patch 22/);
  b.server.close();
});

test('adapter startTopLevel: uses the newest live window capture, drops closed ones, says when the patch is missing', async () => {
  const { createDesktopAdapter } = require('../desktop.js');
  const started = [];
  const globalRef = {
    __velaLocalStarts: new Set([
      { webContents: { isDestroyed: () => false }, start: async (n) => (started.push(['old', n]), { sessionId: n.sessionId }) },
      { webContents: { isDestroyed: () => true }, start: async () => assert.fail('closed window used') },
    ]),
  };
  const desktop = createDesktopAdapter({ buildDir: '/nonexistent', globalRef });
  const id = await desktop.startTopLevel({ cwd: '/repo', message: 'brief', model: 'm' });
  assert.match(id, /^local_[0-9a-f-]{36}$/);
  assert.equal(globalRef.__velaLocalStarts.size, 1, 'the closed window is dropped');
  assert.deepEqual({ ...started[0][1], sessionId: 'x' }, { sessionId: 'x', cwd: '/repo', message: 'brief', typedText: 'brief', firstMessageTypedHere: false, firstMessageTextNotTyped: true, useWorktree: false, model: 'm' });
  await assert.rejects(createDesktopAdapter({ buildDir: '/nonexistent', globalRef: {} }).startTopLevel({ cwd: '/r', message: 'b' }), (e) => e.status === 503 && e.noCapture === true);
  await assert.rejects(createDesktopAdapter({ buildDir: '/nonexistent', globalRef: { __velaLocalStarts: new Set() } }).startTopLevel({ cwd: '/r', message: 'b' }), /no open Claude window/);
});
