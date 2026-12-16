'use strict';
// `vela-bridge outbox retire`: moves held CEO reports queued before a cutoff to the dead-letter file, sends nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { createInboundOutbox, parseCutoff, withFileLock, lockIsStale, RETIRE_REASON } = require('../inbound.js');

const CLI = path.join(__dirname, '..', 'cli.js');
const CONV = '3d074cbe-fb8f-4a74-a451-659e54aee220';
const TOKEN = 'tok-' + 'b'.repeat(40);
const SECRET = 'SECRET-REPORT-TEXT דוח סודי';
const T0 = Date.parse('2026-12-16T09:00:00Z');

function tmpState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vela-retire-'));
  const tokenFile = path.join(dir, 'agent.token');
  fs.writeFileSync(tokenFile, TOKEN + '\n', { mode: 0o600 });
  return { dir, tokenFile };
}

function clock(start) {
  let t = start;
  return { now: () => t, set: (ms) => (t = ms) };
}

/** A fetch that records every call and never reaches the network. */
function fetchSpy() {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: init && init.body });
    return new Response(JSON.stringify({ status: 'admitted' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fn, calls };
}

/** An outbox with reports queued at T0-1 ms, T0 and T0+1 ms (plus a 2-part report at T0-60 s). */
function seeded({ dir, tokenFile, fetchImpl }) {
  const c = clock(T0 - 60000);
  const ceo = { inbound: { url: 'http://127.0.0.1:9/agent-tools/v1/inbound', tokenFile, conversationId: CONV } };
  const outbox = createInboundOutbox({ getCeo: () => ceo, stateDir: dir, now: c.now, fetchImpl });
  outbox.enqueue({ key: 'turn-old-big', source: 'Vela OSS Core lead 1', text: `${SECRET} ${'x'.repeat(20 * 1024)}` });
  c.set(T0 - 1);
  outbox.enqueue({ key: 'turn-before', source: 'Vela OSS Dev tooling lead 15', text: SECRET });
  c.set(T0);
  outbox.enqueue({ key: 'turn-equal', source: 'Vela OSS Core lead 1', text: SECRET });
  c.set(T0 + 1);
  outbox.enqueue({ key: 'turn-after', source: 'Vela OSS Core lead 1', text: SECRET });
  return { outbox, c, ceo };
}

const pendingKeys = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'vela-bridge-outbox.json'), 'utf8')).items.map((item) => item.key).sort();
const deadLines = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, 'vela-bridge-dead-letter.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
};

function runCli(args, dir) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, VELA_STATE_DIR: dir, VELA_BRIDGE_CONFIG: path.join(dir, 'no-bridge-config.json') } }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

function snapshot(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    out[name] = stat.isFile() ? `${stat.mtimeMs} ${fs.readFileSync(file, 'utf8')}` : 'dir';
  }
  return out;
}

test('parseCutoff: ISO-8601 with time and zone only', () => {
  assert.equal(parseCutoff('2026-12-16T09:00:00Z'), T0);
  assert.equal(parseCutoff('2026-12-16T11:00:00+02:00'), T0);
  assert.equal(parseCutoff('2026-12-16T09:00:00.000Z'), T0);
  for (const bad of ['2026-12-16', '2026-12-16T09:00:00', 'yesterday', '', '2026-13-40T99:00:00Z']) assert.throws(() => parseCutoff(bad), /ISO-8601/, bad);
});

test('cutoff boundary: only items queued strictly before it move; equal and later are kept; nothing is sent', () => {
  const { dir, tokenFile } = tmpState();
  const spy = fetchSpy();
  seeded({ dir, tokenFile, fetchImpl: spy.fn });
  const retirer = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: spy.fn, now: () => T0 + 5000 });
  const result = retirer.retire({ queuedBefore: T0 });
  assert.equal(result.retired, 3); // turn-old-big:1, turn-old-big:2, turn-before
  assert.equal(result.matched, 3);
  assert.equal(result.pending, 2);
  assert.deepEqual(result.bySource, { 'Vela OSS Core lead 1': 2, 'Vela OSS Dev tooling lead 15': 1 });
  assert.deepEqual(pendingKeys(dir), ['turn-after', 'turn-equal']);
  const dead = deadLines(dir);
  assert.deepEqual(dead.map((d) => d.key).sort(), ['turn-before', 'turn-old-big:1', 'turn-old-big:2']);
  for (const d of dead) assert.equal(d.reason, RETIRE_REASON);
  assert.equal(dead.find((d) => d.key === 'turn-before').text, SECRET, 'the dead letter keeps the report whole');
  assert.equal(fs.statSync(path.join(dir, 'vela-bridge-dead-letter.jsonl')).mode & 0o777, 0o600);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'status', 'vela-bridge-inbound.json'), 'utf8'));
  assert.equal(status.pending, 2);
  assert.equal(status.dead_letters, 3);
  assert.equal(spy.calls.length, 0, 'retire sends nothing');
  assert.equal(fs.existsSync(path.join(dir, 'vela-bridge-outbox.json.lock')), false, 'lock released');
  // A second run finds nothing more before the same cutoff.
  assert.equal(retirer.retire({ queuedBefore: T0 }).retired, 0);
  assert.equal(deadLines(dir).length, 3);
});

test('dead-letter append failure: the item stays pending, nothing is lost, the error carries the counts', () => {
  const { dir, tokenFile } = tmpState();
  seeded({ dir, tokenFile, fetchImpl: fetchSpy().fn });
  fs.mkdirSync(path.join(dir, 'vela-bridge-dead-letter.jsonl')); // append to a directory fails
  const retirer = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn });
  assert.throws(() => retirer.retire({ queuedBefore: T0 }), (error) => error.retired === 0 && error.pending === 5 && /dead-letter append failed \(EISDIR\)/.test(error.message));
  assert.deepEqual(pendingKeys(dir), ['turn-after', 'turn-before', 'turn-equal', 'turn-old-big:1', 'turn-old-big:2']);
});

test('dead-letter append failure midway: appended items are retired, the failed one and the rest stay pending', () => {
  const { dir, tokenFile } = tmpState();
  seeded({ dir, tokenFile, fetchImpl: fetchSpy().fn });
  const deadFile = path.join(dir, 'vela-bridge-dead-letter.jsonl');
  const realAppend = fs.appendFileSync;
  let appends = 0;
  fs.appendFileSync = (file, ...rest) => {
    if (file === deadFile && ++appends === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return realAppend(file, ...rest);
  };
  try {
    const retirer = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn });
    assert.throws(() => retirer.retire({ queuedBefore: T0 }), (error) => error.retired === 1 && error.pending === 4 && /ENOSPC/.test(error.message));
  } finally {
    fs.appendFileSync = realAppend;
  }
  assert.deepEqual(deadLines(dir).map((d) => d.key), ['turn-old-big:1']);
  assert.deepEqual(pendingKeys(dir), ['turn-after', 'turn-before', 'turn-equal', 'turn-old-big:2']);
});

test('CLI dry run: counts, sources and key suffixes; writes nothing', async () => {
  const { dir, tokenFile } = tmpState();
  seeded({ dir, tokenFile, fetchImpl: fetchSpy().fn });
  const before = snapshot(dir);
  const out = await runCli(['outbox', 'retire', '--queued-before', '2026-12-16T09:00:00Z', '--dry-run'], dir);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /dry run: 3 report\(s\) queued before 2026-12-16T09:00:00\.000Z would be retired; 5 pending in all; nothing written/);
  assert.match(out.stdout, /2 {2}Vela OSS Core lead 1/);
  assert.match(out.stdout, /1 {2}Vela OSS Dev tooling lead 15/);
  assert.match(out.stdout, /keys \(last 8 chars\): ld-big:1 ld-big:2 n-before/);
  assert.match(out.stdout, new RegExp(`^state dir: ${path.basename(dir)} \\(from VELA_STATE_DIR\\)$`, 'm'));
  assert.match(out.stdout, /in flight .* may still reach the CEO/);
  assert.deepEqual(snapshot(dir), before, 'dry run writes nothing (no lock, no status, no alert)');
});

test('CLI real run: retires, updates the status file; output never has report text, tokens or paths', async () => {
  const { dir, tokenFile } = tmpState();
  seeded({ dir, tokenFile, fetchImpl: fetchSpy().fn });
  const out = await runCli(['outbox', 'retire', '--queued-before', '2026-12-16T11:00:00+02:00'], dir);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /retired 3 of 3 report\(s\) queued before 2026-12-16T09:00:00\.000Z to the dead-letter file; 2 still pending/);
  assert.deepEqual(pendingKeys(dir), ['turn-after', 'turn-equal']);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'status', 'vela-bridge-inbound.json'), 'utf8'));
  assert.equal(status.pending, 2);
  assert.equal(status.dead_letters, 3);
  const all = out.stdout + out.stderr;
  for (const banned of ['SECRET', 'סודי', TOKEN, tokenFile, 'agent.token', dir]) assert.equal(all.includes(banned), false, banned);
  // The failure output is just as clean.
  const fail = tmpState();
  seeded({ dir: fail.dir, tokenFile: fail.tokenFile, fetchImpl: fetchSpy().fn });
  fs.mkdirSync(path.join(fail.dir, 'vela-bridge-dead-letter.jsonl'));
  const bad = await runCli(['outbox', 'retire', '--queued-before', '2026-12-16T09:00:00Z'], fail.dir);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /outbox retire stopped: dead-letter append failed \(EISDIR\); 0 retired, 5 still pending/);
  for (const banned of ['SECRET', TOKEN, fail.tokenFile, fail.dir]) assert.equal((bad.stdout + bad.stderr).includes(banned), false, banned);
});

test('CLI: refuses a bad cutoff, a bad subcommand and a corrupt outbox without writing', async () => {
  const { dir } = tmpState();
  assert.match((await runCli(['outbox', 'retire', '--queued-before', '2026-12-16'], dir)).stderr, /ISO-8601/);
  assert.match((await runCli(['outbox', 'retire'], dir)).stderr, /needs --queued-before/);
  assert.match((await runCli(['outbox', 'purge', '--queued-before', '2026-12-16T09:00:00Z'], dir)).stderr, /usage: vela-bridge outbox retire/);
  assert.match((await runCli(['outbox', 'retire', '--queued-before', '2026-12-16T09:00:00Z'], dir)).stdout, /no outbox file/);
  fs.writeFileSync(path.join(dir, 'vela-bridge-outbox.json'), '{not json');
  const before = snapshot(dir);
  const out = await runCli(['outbox', 'retire', '--queued-before', '2026-12-16T09:00:00Z'], dir);
  assert.equal(out.code, 1);
  assert.match(out.stderr, /not a valid outbox; nothing changed/);
  assert.deepEqual(snapshot(dir), before);
});

test('write failure after the appends: error code and counts, no path; the appended items stay retired', () => {
  const { dir, tokenFile } = tmpState();
  seeded({ dir, tokenFile, fetchImpl: fetchSpy().fn });
  const retirer = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn });
  fs.mkdirSync(`${retirer.files.file}.${process.pid}.tmp`); // the atomic write's temp file cannot be created
  assert.throws(
    () => retirer.retire({ queuedBefore: T0 }),
    (error) => error.retired === 3 && /^outbox write failed \(EISDIR\).*3 retired, 2 still pending$/.test(error.message) && !error.message.includes(dir),
  );
  assert.equal(deadLines(dir).length, 3);
  assert.equal(pendingKeys(dir).length, 5, 'the file itself is unchanged');
  // A bridge reading this state never sends or keeps the retired items: their dead-letter records drop them.
  const bridge = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn });
  assert.deepEqual(bridge.pending().map((item) => item.key).sort(), ['turn-after', 'turn-equal']);
});

test('lock contention: the bridge never writes unlocked or blocks; C survives, retired A is never sent', async () => {
  const { dir, tokenFile } = tmpState();
  const spy = fetchSpy();
  const { outbox: bridge, c } = seeded({ dir, tokenFile, fetchImpl: spy.fn });
  const retirer = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn });
  let blockedMs = null;
  let flushed = null;
  retirer.retire({
    queuedBefore: T0,
    // Retire holds the lock and has read the file; the bridge enqueues C and ticks meanwhile.
    afterRead: () => {
      c.set(T0 + 2);
      const started = Date.now();
      bridge.enqueue({ key: 'turn-C', source: 'Vela OSS Core lead 1', text: 'fresh report' });
      bridge.setSeen('local_x', 'act-1');
      bridge.saveSeen();
      blockedMs = Date.now() - started;
      assert.equal(pendingKeys(dir).includes('turn-C'), false, 'no unlocked write while retire holds the lock');
      flushed = bridge.flush();
    },
  });
  assert.ok(blockedMs < 200, `the bridge did not wait for the lock (${blockedMs} ms)`);
  assert.deepEqual(await flushed, { sent: 0, deferred: true }, 'no send while another writer holds the lock');
  assert.equal(spy.calls.length, 0);
  // Next tick: the deferred save lands; C is kept, the retired items are gone and never sent.
  bridge.saveSeen();
  assert.deepEqual(pendingKeys(dir), ['turn-C', 'turn-after', 'turn-equal']);
  c.set(T0 + 10);
  await bridge.flush();
  assert.deepEqual(spy.calls.map((call) => JSON.parse(call.body).idempotency_key).sort(), ['turn-C', 'turn-after', 'turn-equal']);
  assert.deepEqual(pendingKeys(dir), []);
  assert.equal(deadLines(dir).length, 3, 'nothing dead-lettered twice');
});

test('concurrent bridge: a later loop save, enqueue or flush never resurrects or sends a retired item (CLI)', async () => {
  const { dir, tokenFile } = tmpState();
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      requests.push(JSON.parse(body).idempotency_key);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'admitted' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { outbox: bridge, c, ceo } = seeded({ dir, tokenFile, fetchImpl: fetch });
    ceo.inbound.url = `http://127.0.0.1:${server.address().port}/agent-tools/v1/inbound`;
    const out = await runCli(['outbox', 'retire', '--queued-before', '2026-12-16T09:00:00Z'], dir);
    assert.equal(out.code, 0, out.stderr);
    bridge.setSeen('local_x', 'act-1');
    bridge.saveSeen();
    assert.deepEqual(pendingKeys(dir), ['turn-after', 'turn-equal'], 'the loop save did not write the retired items back');
    c.set(T0 + 2);
    bridge.enqueue({ key: 'turn-new', source: 'Vela OSS Core lead 1', text: 'new' });
    assert.deepEqual(bridge.pending().map((item) => item.key).sort(), ['turn-after', 'turn-equal', 'turn-new']);
    await bridge.flush();
    assert.deepEqual(requests.sort(), ['turn-after', 'turn-equal', 'turn-new']);
    assert.deepEqual(pendingKeys(dir), []);
    assert.equal(deadLines(dir).length, 3, 'nothing was dead-lettered twice');
    const status = JSON.parse(fs.readFileSync(path.join(dir, 'status', 'vela-bridge-inbound.json'), 'utf8'));
    assert.equal(status.dead_letters, 3, "the bridge's status counts the CLI's dead letters too");
  } finally {
    server.close();
  }
});

test('in flight: an item retired while its send runs is never dead-lettered twice; the rest are skipped before sending', async () => {
  const { dir, tokenFile } = tmpState();
  const sent = [];
  const logs = [];
  let retiredMidway = false;
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body).idempotency_key);
    if (!retiredMidway) {
      retiredMidway = true;
      createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn }).retire({ queuedBefore: T0 });
    }
    return new Response(JSON.stringify({ status: 'admitted' }), { status: 200 });
  };
  const c = clock(T0 - 60000);
  const ceo = { inbound: { url: 'http://127.0.0.1:9/agent-tools/v1/inbound', tokenFile, conversationId: CONV } };
  const bridge = createInboundOutbox({ getCeo: () => ceo, stateDir: dir, now: c.now, fetchImpl, log: (line) => logs.push(line) });
  bridge.enqueue({ key: 'turn-old', source: 's', text: SECRET });
  c.set(T0 - 1);
  bridge.enqueue({ key: 'turn-before', source: 's', text: SECRET });
  c.set(T0 + 1);
  bridge.enqueue({ key: 'turn-after', source: 's', text: SECRET });
  c.set(T0 + 10);
  assert.deepEqual(await bridge.flush(), { sent: 2 });
  assert.deepEqual(sent, ['turn-old', 'turn-after'], 'turn-before was retired before its send');
  assert.deepEqual(deadLines(dir).map((d) => `${d.key} ${d.reason}`), [`turn-old ${RETIRE_REASON}`, `turn-before ${RETIRE_REASON}`], 'one record each, no second dead letter');
  assert.ok(logs.some((line) => /turn-old was admitted while outbox retire took it \(in flight\)/.test(line)));
  assert.deepEqual(pendingKeys(dir), []);
});

test('the outbox lock: a live writer is waited for and never stolen, however old its lock', () => {
  const { dir, tokenFile } = tmpState();
  seeded({ dir, tokenFile, fetchImpl: fetchSpy().fn });
  const retirer = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn });
  const lockFile = retirer.files.lockFile;
  const started = Date.now();
  withFileLock(lockFile, () => {
    assert.throws(() => retirer.retire({ queuedBefore: T0, lockWaitMs: 200 }), /locked by another writer/);
  });
  assert.ok(Date.now() - started >= 190, 'waited for the holder');
  // A live pid whose lock is an hour old is still held.
  fs.writeFileSync(lockFile, `${process.pid} n0nce\n`);
  const old = (Date.now() - 3600 * 1000) / 1000;
  fs.utimesSync(lockFile, old, old);
  assert.equal(lockIsStale(lockFile), false);
  assert.throws(() => retirer.retire({ queuedBefore: T0, lockWaitMs: 50 }), /locked by another writer/);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), `${process.pid} n0nce\n`, 'not stolen, not unlinked');
  assert.equal(pendingKeys(dir).length, 5);
  assert.equal(deadLines(dir).length, 0);
  // A dead pid is stale and taken over.
  fs.writeFileSync(lockFile, '999999 dead\n');
  assert.equal(lockIsStale(lockFile), true);
  assert.equal(retirer.retire({ queuedBefore: T0, lockWaitMs: 50 }).retired, 3);
  assert.equal(fs.existsSync(lockFile), false, 'own lock released');
});

test('the outbox lock: no pid is stale only after 30 s; an unreadable lock is never stale; release only our own', () => {
  const { dir } = tmpState();
  const lockFile = path.join(dir, 'x.lock');
  fs.writeFileSync(lockFile, '');
  assert.equal(lockIsStale(lockFile), false, 'a fresh empty lock: its writer may still be writing the pid');
  const old = (Date.now() - 31 * 1000) / 1000;
  fs.utimesSync(lockFile, old, old);
  assert.equal(lockIsStale(lockFile), true);
  fs.writeFileSync(lockFile, '999999 dead\n');
  fs.chmodSync(lockFile, 0o000);
  assert.equal(lockIsStale(lockFile), false, 'unreadable: never stale');
  fs.chmodSync(lockFile, 0o600);
  fs.unlinkSync(lockFile);
  // If our lock was replaced by another writer's, our release leaves theirs alone.
  withFileLock(lockFile, () => fs.writeFileSync(lockFile, `${process.pid} someone-else\n`));
  assert.equal(fs.readFileSync(lockFile, 'utf8'), `${process.pid} someone-else\n`);
});

test('CLI: a lock it cannot create (EACCES) fails with the code, nothing changed, no path', async () => {
  const { dir, tokenFile } = tmpState();
  seeded({ dir, tokenFile, fetchImpl: fetchSpy().fn });
  fs.mkdirSync(path.join(dir, 'status'), { recursive: true });
  const before = snapshot(dir);
  fs.chmodSync(dir, 0o555);
  try {
    const out = await runCli(['outbox', 'retire', '--queued-before', '2026-12-16T09:00:00Z'], dir);
    assert.equal(out.code, 1);
    assert.match(out.stderr, /outbox retire stopped: outbox lock failed \(EACCES\); nothing changed/);
    assert.equal((out.stdout + out.stderr).includes(dir), false);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  assert.deepEqual(snapshot(dir), before);
});

test('a lock that never turns stale: after 5 min of deferred flushes an alert is raised; cleared when the lock is free', async () => {
  const { dir, tokenFile } = tmpState();
  const spy = fetchSpy();
  const { outbox: bridge, c } = seeded({ dir, tokenFile, fetchImpl: spy.fn });
  const lockFile = bridge.files.lockFile;
  fs.mkdirSync(lockFile); // a non-file at the lock path: never stale, never takeable
  const status = () => JSON.parse(fs.readFileSync(bridge.files.statusFile, 'utf8'));
  const alerts = () => (fs.existsSync(bridge.files.alertFile) ? fs.readFileSync(bridge.files.alertFile, 'utf8') : '');
  c.set(T0 + 10);
  assert.deepEqual(await bridge.flush(), { sent: 0, deferred: true });
  c.set(T0 + 10 + 4 * 60 * 1000);
  await bridge.flush();
  assert.equal(alerts().includes('outbox lock'), false, 'no alert before 5 min');
  c.set(T0 + 10 + 5 * 60 * 1000);
  await bridge.flush();
  assert.equal(status().state, 'alert');
  assert.match(status().line, /outbox lock .* held by another writer for 5 min or more/);
  await bridge.flush();
  assert.equal(alerts().split('\n').filter((line) => line.includes('outbox lock')).length, 1, 'one alert line, not one per tick');
  assert.equal(spy.calls.length, 0);
  fs.rmdirSync(lockFile);
  await bridge.flush();
  assert.notEqual(status().line.includes('outbox lock'), true, 'alert cleared once the lock is free');
  assert.equal(spy.calls.length, 5, 'delivery resumed');
});

test('a second retire after "outbox write failed" never appends the same items again', () => {
  const { dir, tokenFile } = tmpState();
  seeded({ dir, tokenFile, fetchImpl: fetchSpy().fn });
  const first = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn });
  const blocker = `${first.files.file}.${process.pid}.tmp`;
  fs.mkdirSync(blocker);
  assert.throws(() => first.retire({ queuedBefore: T0 }), /outbox write failed/);
  fs.rmdirSync(blocker);
  assert.equal(deadLines(dir).length, 3);
  const second = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn });
  const result = second.retire({ queuedBefore: T0 });
  assert.equal(result.retired, 0);
  assert.equal(result.pending, 2);
  assert.equal(deadLines(dir).length, 3, 'no duplicate dead letters');
  assert.deepEqual(pendingKeys(dir), ['turn-after', 'turn-equal'], 'the file now matches the records');
  assert.equal(JSON.parse(fs.readFileSync(second.files.statusFile, 'utf8')).dead_letters, 3);
});
