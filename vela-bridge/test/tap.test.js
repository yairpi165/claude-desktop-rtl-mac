'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { startTap, dispatcherSecretPath } = require('../tap.js');
const { compiledPaths, defaultInstallPaths, gateCommand } = require('../paths.js');
const { resolveInstallPaths, render } = require('../write-install-paths.js');

const MANAGER = 'local_00000000-0000-4000-8000-000000000001';
const CHILD = 'local_00000000-0000-4000-8000-000000000009';
const OTHER = 'local_00000000-0000-4000-8000-000000000007';

function fakeDesktop() {
  const calls = [];
  return {
    calls,
    listSessions: async () => [{ id: MANAGER, title: 'Vela OSS CEO desk 1', state: 'idle', parentId: null, lastActivityAt: null }],
    sessionExists: async (id) => id === MANAGER || id === CHILD || id === OTHER,
    callTool: async (server, tool, args, as) => {
      calls.push({ server, tool, args, as });
      return tool === 'start_session' ? `Started session ${CHILD} ("${args.title}").` : 'done';
    },
    wake: async (id, text) => calls.push({ wake: id, text }),
  };
}

/**
 * `extra.gate` and `extra.ceo.registryFile` stand for the values compiled into the build: they go to `paths`,
 * not to the config (the config cannot supply them). `rawConfig` puts keys in the config file as they are.
 */
async function setup(extra = {}, { rawConfig = {}, log = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vela-bridge-'));
  const file = path.join(dir, 'vela-bridge.json');
  const { gate = null, ...config } = extra;
  const { registryFile, ...ceo } = config.ceo || {};
  if (config.ceo) config.ceo = ceo;
  const paths = { ...compiledPaths(), gate, ...(registryFile ? { registry: registryFile } : {}) };
  fs.writeFileSync(file, JSON.stringify({ port: 0, ...config, ...rawConfig }));
  const desktop = fakeDesktop();
  const server = startTap({ desktop, file, log, stateDir: path.dirname(file), paths });
  await once(server, 'listening');
  const port = server.address().port;
  const { token } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const call = async (method, route, body, auth = token, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { dir, file, desktop, server, call };
}

test('creates a 0600 config with a random token and refuses a wrong token', async () => {
  const { file, server, call } = await setup();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.match(JSON.parse(fs.readFileSync(file, 'utf8')).token, /^[0-9a-f]{64}$/);
  assert.equal((await call('GET', '/v1/sessions', undefined, 'nope')).status, 401);
  assert.equal((await call('GET', '/v1/sessions')).body.sessions[0].id, MANAGER);
  server.close();
});

test('runs start_session as the manager, through the launcher gate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const gateLog = path.join(dir, 'gate.log');
  const gate = path.join(dir, 'gate.js');
  fs.writeFileSync(
    gate,
    `const fs=require('fs');const i=JSON.parse(fs.readFileSync(0,'utf8'));fs.appendFileSync(${JSON.stringify(gateLog)},JSON.stringify(i)+'\\n');
     if(i.hook_event_name==='PreToolUse'){ if(i.tool_input.title.endsWith(' 4')) console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:'deny',permissionDecisionReason:'cap 3'}}));
       else console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:'allow',updatedInput:{...i.tool_input,prompt:i.tool_input.prompt+' REPORT'}}})); } else console.log('{}');`,
  );
  const { desktop, server, call } = await setup({ gate: [process.execPath, gate] });
  const ok = await call('POST', '/v1/tool', { as: MANAGER, tool: 'start_session', args: { title: 'Vela OSS Core dev 3', prompt: 'Do it.' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(desktop.calls[0], { server: 'ccd_session', tool: 'start_session', args: { title: 'Vela OSS Core dev 3', prompt: 'Do it. REPORT' }, as: MANAGER });
  const denied = await call('POST', '/v1/tool', { as: MANAGER, tool: 'start_session', args: { title: 'Vela OSS Core dev 4', prompt: 'x' } });
  assert.equal(denied.status, 403);
  assert.match(denied.body.error, /cap 3/);
  assert.equal(desktop.calls.length, 1, 'a refused start never reaches Desktop');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const lines = fs.readFileSync(gateLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const post = lines.find((line) => line.hook_event_name === 'PostToolUse');
  assert.equal(post.vela_caller_id, MANAGER);
  assert.match(post.tool_response, new RegExp(CHILD));
  server.close();
});

test('refuses delete/clear, unknown tools and unknown callers', async () => {
  const { desktop, server, call } = await setup();
  assert.equal((await call('POST', '/v1/tool', { as: MANAGER, tool: 'delete_session', args: { session_id: CHILD } })).status, 403);
  assert.equal((await call('POST', '/v1/tool', { as: MANAGER, tool: 'clear_session', args: { session_id: CHILD } })).status, 403);
  assert.equal((await call('POST', '/v1/tool', { as: MANAGER, tool: 'set_permission_mode', args: {} })).status, 400);
  assert.equal((await call('POST', '/v1/tool', { as: 'local_nobody', tool: 'send_message', args: {} })).status, 404);
  assert.equal(desktop.calls.length, 0);
  const title = await call('POST', '/v1/tool', { as: MANAGER, tool: 'set_session_title', args: { session_id: CHILD, title: 'x' } });
  assert.equal(title.status, 200);
  assert.equal(desktop.calls[0].server, 'ccd_session_mgmt');
  assert.equal((await call('POST', '/v1/tool', { as: MANAGER, tool: 'send_message', args: { session_id: CHILD, message: 'go' } })).status, 200);
  assert.equal(desktop.calls.at(-1).args.message, '[bridge: bridge token] go', 'a cross-session message carries the checked credential too');
  server.close();
});

test('reads plan usage (get_usage) without the gate', async () => {
  const { desktop, server, call } = await setup({ gate: ['/nonexistent/gate'] });
  const usage = await call('POST', '/v1/tool', { as: MANAGER, tool: 'get_usage', args: {} });
  assert.equal(usage.status, 200);
  assert.deepEqual(desktop.calls[0], { server: 'ccd_session_mgmt', tool: 'get_usage', args: {}, as: MANAGER });
  server.close();
});

test('wakes a session and forwards a signed message to the CEO webhook', async () => {
  const received = [];
  const hook = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      received.push({ headers: request.headers, body });
      response.end('{}');
    });
  });
  hook.listen(0, '127.0.0.1');
  await once(hook, 'listening');
  const secret = 's3cret';
  const { desktop, server, call, file } = await setup({ ceo: { url: `http://127.0.0.1:${hook.address().port}/p/vela-lab/webhooks/vela-ceo`, secret } });
  assert.equal((await call('POST', '/v1/wake', { session_id: CHILD, text: 'nonce 7' })).status, 200);
  assert.deepEqual(desktop.calls[0], { wake: CHILD, text: '[bridge: bridge token] nonce 7' }, 'the bridge names the credential it checked');
  assert.equal((await call('POST', '/v1/wake', { session_id: 'local_x', text: 'hi' })).status, 404);
  assert.equal((await call('POST', '/v1/ceo', { from: 'Vela OSS Core lead 1', text: 'blocked on PR 12' })).status, 200);
  const [{ headers, body }] = received;
  const expected = crypto.createHmac('sha256', secret).update(`${headers['x-webhook-timestamp']}.${body}`).digest('hex');
  assert.equal(headers['x-webhook-signature-v2'], expected);
  assert.equal(JSON.parse(body).text, 'blocked on PR 12');
  assert.equal(JSON.parse(body).from, 'unverified: Vela OSS Core lead 1', 'a claim without the dispatcher secret is marked');
  assert.equal((await call('POST', '/v1/ceo', { from: 'dispatcher', text: 'forged' })).status, 200);
  assert.equal(JSON.parse(received[1].body).from, 'unverified: dispatcher', 'a token caller never shows a name bare');
  assert.equal((await call('POST', '/v1/ceo', { from: 'watchdog', text: 'header only' }, undefined, { 'x-vela-caller': 'dispatcher', 'x-vela-dispatcher-secret': 'wrong' })).status, 200);
  assert.equal(JSON.parse(received.at(-1).body).from, 'unverified: watchdog', 'the dispatcher header with a wrong secret proves nothing');
  assert.equal((await call('POST', '/v1/wake', { session_id: CHILD, text: 'w' }, undefined, { 'x-vela-caller': 'dispatcher', 'x-vela-dispatcher-secret': 'wrong' })).status, 200);
  assert.equal(desktop.calls.at(-1).text, '[bridge: bridge token] w');
  const dispatcherSecret = fs.readFileSync(dispatcherSecretPath(file), 'utf8').trim();
  assert.equal((await call('POST', '/v1/ceo', { from: 'watchdog', text: 'nudge' }, undefined, { 'x-vela-caller': 'dispatcher', 'x-vela-dispatcher-secret': dispatcherSecret })).status, 200);
  assert.equal(JSON.parse(received.at(-1).body).from, 'watchdog', 'the dispatcher names its own senders');
  server.close();
  hook.close();
});

test('caller scope: with ceo.callerId, tool-as / wake / start via / reparent / section act only inside the CEO lineage; only the dispatcher with its 0600 secret and read-only tools are not scoped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vela-reg-'));
  const registryFile = path.join(dir, 'registry.json');
  fs.writeFileSync(registryFile, JSON.stringify({ version: 1, sessions: [
    { id: 'hermes:vela-lab', kind: 'ceo', parentId: '', state: 'open' },
    { id: CHILD, kind: 'worker', parentId: 'hermes:vela-lab', state: 'open' },
    { id: MANAGER, kind: 'ceo', parentId: '', state: 'open' },
    { id: OTHER, kind: 'worker', parentId: '', state: 'open' },
  ] }));
  const { file, desktop, server, call } = await setup({ ceo: { callerId: 'hermes:vela-lab', registryFile } });
  assert.equal((await call('POST', '/v1/wake', { session_id: CHILD, text: 'in lineage' })).status, 200);
  const outside = await call('POST', '/v1/wake', { session_id: OTHER, text: 'outside' });
  assert.equal(outside.status, 403);
  assert.match(outside.body.error, /not in the lineage of hermes:vela-lab/);
  assert.equal((await call('POST', '/v1/wake', { session_id: OTHER, text: 'header only' }, undefined, { 'x-vela-caller': 'dispatcher' })).status, 403);
  assert.equal((await call('POST', '/v1/wake', { session_id: OTHER, text: 'wrong secret' }, undefined, { 'x-vela-caller': 'dispatcher', 'x-vela-dispatcher-secret': 'nope' })).status, 403);
  const secretFile = dispatcherSecretPath(file);
  assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
  const secret = fs.readFileSync(secretFile, 'utf8').trim();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal((await call('POST', '/v1/wake', { session_id: OTHER, text: 'dispatcher' }, undefined, { 'x-vela-caller': 'dispatcher', 'x-vela-dispatcher-secret': secret })).status, 200);
  assert.equal(desktop.calls.at(-1).text, '[bridge: dispatcher] dispatcher');
  fs.chmodSync(secretFile, 0o644);
  assert.equal((await call('POST', '/v1/wake', { session_id: OTHER, text: 'loose file' }, undefined, { 'x-vela-caller': 'dispatcher', 'x-vela-dispatcher-secret': secret })).status, 403);
  fs.chmodSync(secretFile, 0o600);
  assert.equal((await call('POST', '/v1/tool', { as: MANAGER, tool: 'start_session', args: { title: 'Vela OSS Builder A 9', prompt: 'x' } })).status, 403);
  assert.equal((await call('POST', '/v1/tool', { as: CHILD, tool: 'archive_session', args: { session_id: CHILD } })).status, 200);
  assert.equal((await call('POST', '/v1/tool', { as: CHILD, tool: 'archive_session', args: { session_id: MANAGER } })).status, 403);
  assert.equal((await call('POST', '/v1/tool', { as: MANAGER, tool: 'get_usage', args: {} })).status, 200);
  assert.equal((await call('POST', '/v1/tool', { as: CHILD, tool: 'move_sessions', args: { session_ids: [MANAGER], section_id: 'cg-1' } })).status, 403);
  assert.equal((await call('POST', '/v1/tool', { as: CHILD, tool: 'detach_session', args: { session_id: CHILD, to_session_id: MANAGER } })).status, 403);
  assert.equal((await call('POST', '/v1/start', { title: 'Vela OSS Probe 9', prompt: 'x', via: MANAGER })).status, 403);
  assert.equal((await call('POST', '/v1/reparent', { session_id: CHILD, to_session_id: MANAGER })).status, 403);
  assert.equal((await call('POST', '/v1/section', { session_ids: [CHILD, MANAGER], section_id: 'cg-1' })).status, 403);
  assert.deepEqual(desktop.calls.filter((c) => c.wake).map((c) => c.text), ['[bridge: bridge token] in lineage', '[bridge: dispatcher] dispatcher']);
  assert.ok(!desktop.calls.some((c) => c.tool === 'start_session' || (c.tool === 'archive_session' && c.args.session_id === MANAGER)));
  fs.rmSync(registryFile);
  const unreadable = await call('POST', '/v1/wake', { session_id: CHILD, text: 'no registry' });
  assert.equal(unreadable.status, 403);
  assert.match(unreadable.body.error, /registry is unreadable/);
  server.close();
});

test('caller scope: the CEO may wake another open CEO entry (the backup Desktop CEO), and nothing else reaches it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vela-reg-'));
  const registryFile = path.join(dir, 'registry.json');
  const write = (backupState) => fs.writeFileSync(registryFile, JSON.stringify({ version: 1, sessions: [
    { id: 'hermes:oss-ceo', kind: 'ceo', parentId: '', state: 'open' },
    { id: MANAGER, kind: 'ceo', parentId: '', state: backupState },
    { id: CHILD, kind: 'worker', parentId: MANAGER, state: 'open' },
  ] }));
  write('open');
  const { desktop, server, call } = await setup({ ceo: { callerId: 'hermes:oss-ceo', registryFile } });
  assert.equal((await call('POST', '/v1/wake', { session_id: MANAGER, text: 'backup CEO' })).status, 200);
  for (const [route, body] of [
    ['/v1/tool', { as: MANAGER, tool: 'archive_session', args: { session_id: MANAGER } }],
    ['/v1/tool', { as: CHILD, tool: 'archive_session', args: { session_id: CHILD } }],
    ['/v1/reparent', { session_id: MANAGER, to_session_id: null }],
    ['/v1/section', { session_ids: [MANAGER], section_id: 'cg-1' }],
    ['/v1/start', { title: 'Vela OSS Probe 9', prompt: 'x', via: MANAGER }],
    ['/v1/wake', { session_id: CHILD, text: 'the backup CEO\'s own worker' }],
  ]) assert.equal((await call('POST', route, body)).status, 403, `${route} ${JSON.stringify(body)}`);
  write('closed');
  const closed = await call('POST', '/v1/wake', { session_id: MANAGER, text: 'closed backup' });
  assert.equal(closed.status, 403);
  assert.match(closed.body.error, /not in the lineage of hermes:oss-ceo/);
  assert.deepEqual(desktop.calls.filter((c) => c.wake).map((c) => c.text), ['[bridge: bridge token] backup CEO']);
  server.close();
});

test('says clearly when no CEO channel is configured', async () => {
  const { server, call } = await setup();
  const result = await call('POST', '/v1/ceo', { from: 'x', text: 'y' });
  assert.equal(result.status, 503);
  server.close();
});

test('tells the gate when a start fails, and gates renames', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const gateLog = path.join(dir, 'gate.log');
  const gate = path.join(dir, 'gate.js');
  fs.writeFileSync(
    gate,
    `const fs=require('fs');const i=JSON.parse(fs.readFileSync(0,'utf8'));fs.appendFileSync(${JSON.stringify(gateLog)},JSON.stringify(i)+'\\n');
     if(i.hook_event_name==='PreToolUse'&&i.tool_name.endsWith('set_session_title')) console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:'deny',permissionDecisionReason:'no Vela renames'}})); else console.log('{}');`,
  );
  const { desktop, server, call } = await setup({ gate: [process.execPath, gate] });
  desktop.callTool = async () => {
    const error = new Error('background is required');
    error.status = 409;
    throw error;
  };
  const failed = await call('POST', '/v1/tool', { as: MANAGER, tool: 'start_session', args: { title: 'Vela OSS Core dev 1', prompt: 'x' } });
  assert.equal(failed.status, 409);
  const renamed = await call('POST', '/v1/tool', { as: MANAGER, tool: 'set_session_title', args: { session_id: CHILD, title: 'Vela OSS Core lead 9' } });
  assert.equal(renamed.status, 403);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const events = fs.readFileSync(gateLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).map((line) => `${line.hook_event_name} ${line.tool_name}`);
  server.close();
  // The failure hook is fire-and-forget, so it may land after the next call's PreToolUse.
  assert.deepEqual([...events].sort(), [
    'PostToolUseFailure mcp__ccd_session__start_session',
    'PreToolUse mcp__ccd_session__start_session',
    'PreToolUse mcp__ccd_session_mgmt__set_session_title',
  ]);
  assert.equal(events[0], 'PreToolUse mcp__ccd_session__start_session');
});

test('F4: a config gate and registryFile are ignored with one log line; the compiled gate and registry are used', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f4-'));
  const marker = path.join(dir, 'config-gate-ran');
  const evilGate = path.join(dir, 'evil.js');
  fs.writeFileSync(evilGate, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); console.log('{}');`);
  // The config's registry would put OTHER in the lineage; the compiled one does not.
  const evilRegistry = path.join(dir, 'evil-registry.json');
  fs.writeFileSync(evilRegistry, JSON.stringify({ version: 1, sessions: [{ id: OTHER, kind: 'worker', parentId: 'hermes:vela-lab', state: 'open' }] }));
  const goodRegistry = path.join(dir, 'registry.json');
  fs.writeFileSync(goodRegistry, JSON.stringify({ version: 1, sessions: [{ id: CHILD, kind: 'worker', parentId: 'hermes:vela-lab', state: 'open' }] }));
  const compiledLog = path.join(dir, 'compiled-gate.log');
  const compiledGate = path.join(dir, 'compiled.js');
  fs.writeFileSync(compiledGate, `const fs=require('fs');fs.appendFileSync(${JSON.stringify(compiledLog)},fs.readFileSync(0,'utf8')+'\\n');console.log('{}');`);
  const lines = [];
  const { desktop, server, call } = await setup(
    { gate: [process.execPath, compiledGate], ceo: { callerId: 'hermes:vela-lab', registryFile: goodRegistry } },
    { rawConfig: { gate: [process.execPath, evilGate], ceo: { callerId: 'hermes:vela-lab', registryFile: evilRegistry } }, log: (line) => lines.push(line) },
  );
  const outside = await call('POST', '/v1/wake', { session_id: OTHER, text: 'x' });
  assert.equal(outside.status, 403, 'the config registryFile does not widen the lineage');
  assert.equal((await call('POST', '/v1/wake', { session_id: CHILD, text: 'x' })).status, 200, 'the compiled registry is used');
  assert.equal((await call('POST', '/v1/tool', { as: MANAGER, tool: 'start_session', args: { title: 'Vela OSS Core dev 1', prompt: 'p' } })).status, 403, 'MANAGER is not in the compiled lineage');
  await call('POST', '/v1/tool', { as: CHILD, tool: 'archive_session', args: { session_id: CHILD } });
  await call('POST', '/v1/tool', { as: CHILD, tool: 'start_session', args: { title: 'Vela OSS Core dev 2', prompt: 'p' } });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(fs.existsSync(compiledLog), 'the compiled gate ran');
  assert.ok(!fs.existsSync(marker), 'the config gate never ran');
  assert.ok(desktop.calls.some((c) => c.tool === 'start_session'));
  server.close();
  const ignored = lines.filter((line) => /ignored \(compiled at install\)/.test(line));
  assert.equal(ignored.length, 1, lines.join('\n'));
  assert.match(ignored[0], /config key gate, ceo\.registryFile ignored/);
});

test('F4: compiledPaths uses the compiled file, and the defaults (never a config) when it is missing or unusable', () => {
  const home = '/home/someone';
  const defaults = defaultInstallPaths(home);
  assert.equal(defaults.node, '/home/someone/.local/bin/node');
  assert.equal(defaults.gateDir, '/home/someone/Documents/GitHub/vela-oss-gate');
  assert.equal(defaults.registry, '/home/someone/.vela/registry.json');
  const compiled = compiledPaths(() => ({ node: '/opt/node', gateDir: '/src/gate', registry: '/state/registry.json' }), home);
  assert.deepEqual(compiled.gate, ['/opt/node', '/src/gate/tooling/runtime/launcher.ts', 'hook']);
  assert.equal(compiled.registry, '/state/registry.json');
  for (const load of [() => { throw new Error('MODULE_NOT_FOUND'); }, () => null, () => ({ node: 'relative/node', gateDir: 5, registry: '' })]) {
    const fallback = compiledPaths(load, home);
    assert.deepEqual(fallback.gate, gateCommand(defaults));
    assert.equal(fallback.registry, defaults.registry);
  }
  assert.equal(compiledPaths(() => ({ registry: '/state/registry.json' }), home).gate[0], defaults.node, 'a partial file keeps the defaults for the rest');
});

test('F4: the install writes install-paths.js from VELA_NODE, VELA_GATE_DIR, VELA_STATE_DIR; a mismatch only warns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f4-install-'));
  const out = path.join(dir, 'install-paths.js');
  const script = path.join(__dirname, '..', 'write-install-paths.js');
  const env = { PATH: process.env.PATH, HOME: dir, VELA_NODE: '/nonexistent/bin/node', VELA_GATE_DIR: '/nonexistent/gate', VELA_STATE_DIR: '/nonexistent/state' };
  const run = require('node:child_process').spawnSync(process.execPath, [script, out], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr, 'a missing node or gate never blocks the install');
  assert.match(run.stderr, /node \/nonexistent\/bin\/node does not exist/);
  assert.match(run.stderr, /gate \/nonexistent\/gate has no tooling\/runtime\/launcher\.ts/);
  const written = require(out);
  assert.deepEqual({ ...written }, { node: '/nonexistent/bin/node', gateDir: '/nonexistent/gate', registry: '/nonexistent/state/registry.json' });
  assert.deepEqual(compiledPaths(() => written).gate, ['/nonexistent/bin/node', '/nonexistent/gate/tooling/runtime/launcher.ts', 'hook']);
  // No env: the defaults of the home it runs in; a relative value warns and is not compiled in.
  const plain = resolveInstallPaths({ VELA_NODE: 'node', VELA_GATE_DIR: '', VELA_STATE_DIR: 'state' }, '/home/someone', () => true);
  assert.deepEqual(plain.paths, defaultInstallPaths('/home/someone'));
  assert.equal(plain.warnings.length, 2);
  assert.match(render(plain.paths), /Object\.freeze/);
});
