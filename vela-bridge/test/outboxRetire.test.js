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
const { createInboundOutbox, parseCutoff, withFileLock, RETIRE_REASON } = require('../inbound.js');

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

test('concurrent bridge: a later loop save, enqueue or flush never resurrects or sends a retired item', async () => {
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
    // The running bridge: its outbox holds every item in memory.
    const { outbox: bridge, c, ceo } = seeded({ dir, tokenFile, fetchImpl: fetch });
    ceo.inbound.url = `http://127.0.0.1:${server.address().port}/agent-tools/v1/inbound`;
    // The CLI retires from the file while the bridge keeps running.
    const out = await runCli(['outbox', 'retire', '--queued-before', '2026-12-16T09:00:00Z'], dir);
    assert.equal(out.code, 0, out.stderr);
    // The bridge loop writes again: a watcher tick and a new report.
    bridge.setSeen('local_x', 'act-1');
    bridge.saveSeen();
    assert.deepEqual(pendingKeys(dir), ['turn-after', 'turn-equal'], 'the loop save did not write the retired items back');
    c.set(T0 + 2);
    bridge.enqueue({ key: 'turn-new', source: 'Vela OSS Core lead 1', text: 'new' });
    assert.deepEqual(pendingKeys(dir), ['turn-after', 'turn-equal', 'turn-new']);
    assert.deepEqual(bridge.pending().map((item) => item.key).sort(), ['turn-after', 'turn-equal', 'turn-new']);
    // Delivery works again: only the kept and the new reports go out.
    await bridge.flush();
    assert.deepEqual(requests.sort(), ['turn-after', 'turn-equal', 'turn-new']);
    assert.deepEqual(pendingKeys(dir), []);
    assert.equal(deadLines(dir).length, 3, 'nothing was dead-lettered twice');
  } finally {
    server.close();
  }
});

test('concurrent bridge: an item retired while a flush is sending is skipped before its send', async () => {
  const { dir, tokenFile } = tmpState();
  const sent = [];
  let retiredMidway = false;
  const fetchImpl = async (url, init) => {
    const { idempotency_key: key } = JSON.parse(init.body);
    sent.push(key);
    if (!retiredMidway) {
      retiredMidway = true;
      // Another writer retires everything queued before T0 while this send is in flight.
      createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn }).retire({ queuedBefore: T0 });
    }
    return new Response(JSON.stringify({ status: 'admitted' }), { status: 200 });
  };
  const { outbox: bridge, c, ceo } = seeded({ dir, tokenFile, fetchImpl });
  ceo.inbound.url = 'http://127.0.0.1:9/agent-tools/v1/inbound';
  c.set(T0 + 10);
  await bridge.flush();
  // The first item (turn-old-big:1) was in flight; turn-old-big:2 and turn-before were retired before their sends.
  assert.deepEqual(sent, ['turn-old-big:1', 'turn-equal', 'turn-after']);
  assert.deepEqual(pendingKeys(dir), []);
});

test('the outbox lock: retire waits for it and fails cleanly (writes nothing) when another live writer keeps it', () => {
  const { dir, tokenFile } = tmpState();
  seeded({ dir, tokenFile, fetchImpl: fetchSpy().fn });
  const lockFile = path.join(dir, 'vela-bridge-outbox.json.lock');
  const retirer = createInboundOutbox({ getCeo: () => ({}), stateDir: dir, fetchImpl: fetchSpy().fn });
  const started = Date.now();
  withFileLock(lockFile, () => {
    assert.throws(() => retirer.retire({ queuedBefore: T0 }), /locked by another writer/);
  });
  assert.ok(Date.now() - started >= 4900, 'waited for the holder');
  assert.equal(pendingKeys(dir).length, 5);
  assert.equal(deadLines(dir).length, 0);
  // A lock left by a dead process is stale and taken over.
  fs.writeFileSync(lockFile, '999999');
  assert.equal(retirer.retire({ queuedBefore: T0 }).retired, 3);
});
