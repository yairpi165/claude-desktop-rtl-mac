'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { execFile } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'cli.js');

function run(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

async function fakeBridge(sessions) {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(request.url === '/v1/sessions' ? { sessions } : { session_id: 'local_x', warnings: [], text: 'ok' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
  const config = path.join(dir, 'vela-bridge.json');
  fs.writeFileSync(config, JSON.stringify({ port: server.address().port, token: 't' }), { mode: 0o600 });
  return { server, requests, env: { VELA_BRIDGE_CONFIG: config } };
}

test('start refuses without --cwd, --model or --effort, names the missing flags and calls nothing', async () => {
  const bridge = await fakeBridge([]);
  const base = ['start', '--section', 'cg-1', '--title', 'Vela OSS Core lead 2', '--prompt', 'brief'];
  const none = await run(base, bridge.env);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /missing: --cwd, --model, --effort\)/);
  const noModel = await run([...base, '--cwd', '/r', '--effort', 'high'], bridge.env);
  assert.equal(noModel.code, 1);
  assert.match(noModel.stderr, /missing: --model\)/);
  const child = await run(['start', '--as', 'local_p', '--title', 'Vela OSS Core dev 2', '--prompt', 'brief', '--cwd', '/r', '--model', 'claude-opus-5-5'], bridge.env);
  assert.equal(child.code, 1);
  assert.match(child.stderr, /missing: --effort\)/);
  assert.deepEqual(bridge.requests, [], 'a refused start sends nothing to the bridge');
  const ok = await run([...base, '--cwd', '/r', '--model', 'claude-opus-5-5', '--effort', 'medium'], bridge.env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(bridge.requests, ['POST /v1/start']);
  bridge.server.close();
});

test("sessions prints each session's model, effort and folder", async () => {
  const bridge = await fakeBridge([
    { id: 'local_a', title: 'Vela OSS Core dev 1', state: 'idle', parentId: 'local_p', model: 'claude-opus-5-5', effort: 'medium', cwd: '/r/packages/core' },
    { id: 'local_b', title: 'Old', state: 'running', parentId: null, model: null, effort: null, cwd: null },
  ]);
  const out = await run(['sessions'], bridge.env);
  assert.equal(out.code, 0, out.stderr);
  const lines = out.stdout.trim().split('\n');
  assert.equal(lines[0], 'idle     local_a  Vela OSS Core dev 1  [claude-opus-5-5 medium /r/packages/core]  (parent local_p)');
  assert.equal(lines[1], 'running  local_b  Old  [model ? effort ? cwd ?]');
  bridge.server.close();
});
