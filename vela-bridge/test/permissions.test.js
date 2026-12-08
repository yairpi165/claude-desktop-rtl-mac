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

function signed({ prompt = PROMPT, decision = 'approve', version = P.PROMPT_PAYLOAD, createdAt = NOW - 1000, expiresAt = NOW - 1000 + 900_000, ts = NOW - 500, requestId = crypto.randomUUID(), key = privateKey, digest } = {}) {
  const payload = [version, `session:${prompt.sessionId}`, `request:${prompt.requestId}`, `tool:${prompt.toolName}`, `prompt-sha256:${digest ?? P.promptDigest(prompt)}`, 'input:{}'].join('\n');
  const title = 'אישור הרשאה';
  const text = 'סשן מבקש הרשאה';
  const message = P.canonicalMessage({ requestId, keyFingerprint: fingerprint, decision, payloadSha256: P.sha256Hex(payload), textSha256: P.sha256Hex(`${title}\n${text}`), createdAt, expiresAt, ts });
  const signature = crypto.sign('sha256', message, { key, dsaEncoding: 'der' }).toString('base64');
  return { requestId, title, text, payload, createdAt, expiresAt, decision: { decision, ts, keyFingerprint: fingerprint, signature } };
}

async function withTap(fn, { prompts = [PROMPT], pin = { spki, fingerprint } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-'));
  const pinFile = path.join(dir, 'approvalKey.json');
  fs.writeFileSync(pinFile, JSON.stringify(pin));
  const answered = [];
  const desktop = {
    pendingPermissions: async () => prompts.filter((p) => !answered.some((a) => a.requestId === p.requestId)),
    respondPermission: async (requestId, decision) => answered.push({ requestId, decision }),
  };
  const server = http.createServer(createHandler({ desktop, getConfig: () => ({ token: TOKEN }), dispatcherSecret: () => SECRET, pinFile, now: () => NOW }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const call = async (method, route, body, headers = DISPATCHER) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  try {
    await fn({ call, answered });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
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

test('deny needs a signed deny on a prompt card; an always card allows once', async () => {
  await withTap(async ({ call, answered }) => {
    assert.equal((await call('POST', '/v1/permissions/respond', respond(signed({ decision: 'deny', version: P.ALWAYS_PAYLOAD }), 'deny'))).status, 403);
    assert.equal((await call('POST', '/v1/permissions/respond', respond(signed({ decision: 'deny' }), 'deny'))).status, 200);
    assert.deepEqual(answered, [{ requestId: 'perm-1', decision: 'deny' }]);
  });
  await withTap(async ({ call, answered }) => {
    assert.equal((await call('POST', '/v1/permissions/respond', respond(signed({ version: P.ALWAYS_PAYLOAD })))).status, 200);
    assert.deepEqual(answered, [{ requestId: 'perm-1', decision: 'allow' }]);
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
