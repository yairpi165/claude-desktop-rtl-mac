'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { createHandler } = require('../tap.js');
const P = require('../permissions.js');

const TOKEN = 't'.repeat(64);
const SECRET = 'd'.repeat(64);
const DISPATCHER = { 'x-vela-caller': 'dispatcher', 'x-vela-dispatcher-secret': SECRET };
const NOW = 1_800_000_000_000;

const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const fingerprint = P.sha256Hex(Buffer.from(spki, 'base64'));

const PROMPT = { sessionId: 'local_a', title: 'Builder', requestId: 'perm-1', toolName: 'Bash', input: { command: 'pnpm test', description: 'run tests' } };

function signed({ prompt = PROMPT, decision = 'approve', version = P.PROMPT_PAYLOAD, createdAt = NOW - 1000, expiresAt = NOW - 1000 + 900_000, ts = NOW - 500, requestId = crypto.randomUUID(), key = privateKey, digest, keyFingerprint = fingerprint } = {}) {
  const payload = [version, `session:${prompt.sessionId}`, `request:${prompt.requestId}`, `tool:${prompt.toolName}`, `prompt-sha256:${digest ?? P.promptDigest(prompt)}`, 'input:{}'].join('\n');
  const title = 'אישור הרשאה';
  const text = 'סשן מבקש הרשאה';
  const message = P.canonicalMessage({ requestId, keyFingerprint, decision, payloadSha256: P.sha256Hex(payload), textSha256: P.sha256Hex(`${title}\n${text}`), createdAt, expiresAt, ts });
  const signature = crypto.sign('sha256', message, { key, dsaEncoding: 'der' }).toString('base64');
  return { requestId, title, text, payload, createdAt, expiresAt, decision: { decision, ts, keyFingerprint, signature } };
}

const COMPANY = { sessions: [
  { id: 'hermes:oss-ceo', kind: 'ceo', state: 'open' },
  { id: 'local_a', kind: 'worker', parentId: 'hermes:oss-ceo', state: 'open' },
  { id: 'local_lab', kind: 'worker', parentId: 'hermes:vela-lab', state: 'open' },
] };

async function withTap(fn, { prompts = [PROMPT], pin = { spki, fingerprint }, readRegistry = () => COMPANY, config = { token: TOKEN }, defaultPin = false } = {}) {
  const answered = [];
  const desktop = {
    pendingPermissions: async () => prompts.filter((p) => !answered.some((a) => a.requestId === p.requestId)),
    respondPermission: async (requestId, decision) => answered.push({ requestId, decision }),
  };
  const server = http.createServer(createHandler({ desktop, getConfig: () => config, dispatcherSecret: () => SECRET, ...(defaultPin ? {} : { pin }), readRegistry, now: () => NOW }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const call = async (method, route, body, headers = DISPATCHER) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  try {
    await fn({ call, answered });
  } finally {
    server.close();
  }
}

const respond = (approval, decision = 'allow', prompt = PROMPT) => ({ sessionId: prompt.sessionId, requestId: prompt.requestId, decision, approval });

test('canonicalJson sorts keys at every level (shared vector with permissionRelay.ts)', () => {
  assert.equal(P.canonicalJson({ b: [{ z: 1, a: null }], a: 'x' }), '{"a":"x","b":[{"a":null,"z":1}]}');
  assert.equal(P.promptDigest({ sessionId: 's', requestId: 'r', toolName: 'Bash', input: { command: 'ls' } }), P.sha256Hex('{"input":{"command":"ls"},"request":"r","session":"s","tool":"Bash"}'));
});

test('lists prompts and answers one only for the dispatcher with a valid signature', async () => {
  await withTap(async ({ call, answered }) => {
    assert.equal((await call('GET', '/v1/permissions', undefined, {})).status, 403);
    const listed = await call('GET', '/v1/permissions');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.prompts, [PROMPT]);
    const approval = signed();
    assert.equal((await call('POST', '/v1/permissions/respond', respond(approval), {})).status, 403);
    const ok = await call('POST', '/v1/permissions/respond', respond(approval));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(answered, [{ requestId: 'perm-1', decision: 'allow' }]);
    assert.equal((await call('POST', '/v1/permissions/respond', respond(approval))).status, 404);
  });
});

test('an allow without a valid signature is refused even with the dispatcher secret', async () => {
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const cases = {
    'no approval': undefined,
    'wrong key': signed({ key: other }),
    'tampered payload': { ...signed(), payload: signed().payload.replace('input:{}', 'input:{"x":1}') },
    'signed deny used as allow': signed({ decision: 'deny' }),
    'changed input': signed({ prompt: { ...PROMPT, input: { command: 'rm -rf /' } } }),
    'other prompt': signed({ prompt: { ...PROMPT, requestId: 'perm-2' } }),
    expired: signed({ createdAt: NOW - 1_000_000, expiresAt: NOW - 100_000, ts: NOW - 900_000 }),
    'window too long': signed({ expiresAt: NOW - 1000 + 7_200_000 }),
  };
  await withTap(async ({ call, answered }) => {
    for (const [name, approval] of Object.entries(cases)) {
      const answer = await call('POST', '/v1/permissions/respond', respond(approval));
      assert.equal(answer.status, 403, name);
      assert.match(answer.body.error, /^refused: /, name);
    }
    assert.deepEqual(answered, []);
  });
});

test('deny needs a signed deny; a non-prompt payload is refused', async () => {
  await withTap(async ({ call, answered }) => {
    assert.equal((await call('POST', '/v1/permissions/respond', respond(signed({ decision: 'deny', version: 'vela-permission-always/v1' }), 'deny'))).status, 403);
    assert.equal((await call('POST', '/v1/permissions/respond', respond(signed({ decision: 'deny' }), 'deny'))).status, 200);
    assert.deepEqual(answered, [{ requestId: 'perm-1', decision: 'deny' }]);
  });
});

test('no pin or an inconsistent pin refuses every answer', async () => {
  await withTap(
    async ({ call, answered }) => {
      assert.equal((await call('POST', '/v1/permissions/respond', respond(signed()))).status, 403);
      assert.deepEqual(answered, []);
    },
    { pin: { spki, fingerprint: '0'.repeat(64) } },
  );
});

test('the compiled pin is consistent and is the one a handler uses by default', async () => {
  const compiled = P.compiledPin();
  assert.ok(compiled, 'approval-pin.js holds a consistent spki + fingerprint');
  assert.deepEqual(compiled, { ...require('../approval-pin.js') });
  await withTap(
    async ({ call, answered }) => {
      const answer = await call('POST', '/v1/permissions/respond', respond(signed()));
      assert.equal(answer.status, 403);
      assert.match(answer.body.error, /not the pinned one/);
      assert.deepEqual(answered, []);
    },
    { defaultPin: true },
  );
  assert.equal(P.checkPin({ spki: compiled.spki, fingerprint: '0'.repeat(64) }), null);
  assert.equal(P.checkPin(null), null);
});

test('a config key naming another key file is ignored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-'));
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const otherSpki = other.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const file = path.join(dir, 'approvalKey.json');
  fs.writeFileSync(file, JSON.stringify({ spki: otherSpki, fingerprint: P.sha256Hex(Buffer.from(otherSpki, 'base64')) }));
  try {
    // The tap's own pin (the test key) still decides; the config's file is never read.
    await withTap(
      async ({ call, answered }) => {
        const otherPrint = P.sha256Hex(Buffer.from(otherSpki, 'base64'));
        assert.equal((await call('POST', '/v1/permissions/respond', respond(signed({ key: other.privateKey, keyFingerprint: otherPrint })))).status, 403);
        assert.equal((await call('POST', '/v1/permissions/respond', respond(signed()))).status, 200);
        assert.deepEqual(answered, [{ requestId: 'perm-1', decision: 'allow' }]);
      },
      { config: { token: TOKEN, approvalKeyFile: file } },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only prompts of the company CEO lineage are listed and answered', async () => {
  const outside = { ...PROMPT, sessionId: 'local_other', requestId: 'perm-9' };
  const lab = { ...PROMPT, sessionId: 'local_lab', requestId: 'perm-8' };
  await withTap(
    async ({ call, answered }) => {
      assert.deepEqual((await call('GET', '/v1/permissions')).body.prompts, [PROMPT]);
      for (const prompt of [outside, lab]) {
        const answer = await call('POST', '/v1/permissions/respond', respond(signed({ prompt }), 'allow', prompt));
        assert.equal(answer.status, 404, prompt.sessionId);
        assert.match(answer.body.error, /no longer open/);
      }
      assert.deepEqual(answered, []);
    },
    { prompts: [PROMPT, outside, lab] },
  );
});

test('the config cannot widen the lineage (callerId, registryFile)', async () => {
  const seen = [];
  await withTap(
    async ({ call }) => {
      assert.deepEqual((await call('GET', '/v1/permissions')).body.prompts, [PROMPT]);
      assert.ok(seen.length > 0);
      assert.ok(seen.every((file) => file.endsWith(path.join('.vela', 'registry.json'))), seen.join());
    },
    {
      config: { token: TOKEN, ceo: { callerId: 'hermes:vela-lab', registryFile: '/tmp/fake-registry.json' } },
      prompts: [PROMPT, { ...PROMPT, sessionId: 'local_lab', requestId: 'perm-8' }],
      readRegistry: (file) => { seen.push(file); return COMPANY; },
    },
  );
});

test('an unreadable registry lists nothing and answers nothing', async () => {
  await withTap(
    async ({ call, answered }) => {
      assert.deepEqual((await call('GET', '/v1/permissions')).body.prompts, []);
      assert.equal((await call('POST', '/v1/permissions/respond', respond(signed()))).status, 404);
      assert.deepEqual(answered, []);
    },
    { readRegistry: () => { throw new Error('ENOENT'); } },
  );
});

test('startTap logs that a config approvalKeyFile is ignored', async () => {
  const { startTap } = require('../tap.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-'));
  const file = path.join(dir, 'vela-bridge.json');
  fs.writeFileSync(file, JSON.stringify({ port: 0, approvalKeyFile: '/tmp/x.json' }), { mode: 0o600 });
  const lines = [];
  const server = startTap({ desktop: {}, file, log: (line) => lines.push(line), stateDir: dir });
  await new Promise((resolve) => server.once('listening', resolve));
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(lines.some((line) => /approvalKeyFile is ignored/.test(line)), lines.join('\n'));
  assert.ok(!lines.some((line) => /no approval key compiled in/.test(line)));
});
