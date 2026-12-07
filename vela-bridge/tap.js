'use strict';
// Vela bridge tap: runs inside Claude Desktop's main process (copied into .vite/build by
// vela-bridge.sh) and serves a loopback HTTP API so an outside process (the Vela CEO in Hermes,
// the Vela dispatcher) can drive Code-tab sessions with Desktop's own session tools.
//
//   GET  /v1/sessions                   sessions with state, parent, model
//   POST /v1/tool  {as, tool, args}     run one Desktop session tool AS session `as` (a manager):
//                                       start_session from `as` makes a real child of `as`
//   POST /v1/wake  {session_id, text}   send a message into a session (wakes it when idle)
//   POST /v1/ceo   {from, text}         forward a message to the CEO's Vela conversation (Hermes webhook)
//
// Auth: `Authorization: Bearer <token>`; port and token live in
// ~/Library/Application Support/Claude/vela-bridge.json (mode 0600, created on first start).
// Deleting or clearing sessions is never offered (it stays with the person at the keyboard).
// start_session passes the launcher gate (config `gate`) first, with the same hook JSON a Claude
// Code PreToolUse/PostToolUse hook gets, plus `vela_caller_id`.

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_PORT = 47840;
const MAX_BODY = 256 * 1024;

/** Session tools the bridge may run, by Desktop server. Never delete_session / clear_session. */
const ALLOWED_TOOLS = {
  start_session: 'ccd_session',
  send_message: 'ccd_session_mgmt',
  list_sessions: 'ccd_session_mgmt',
  get_session: 'ccd_session_mgmt',
  set_session_title: 'ccd_session_mgmt',
  set_session_model: 'ccd_session_mgmt',
  set_session_effort: 'ccd_session_mgmt',
  archive_session: 'ccd_session_mgmt',
  unarchive_session: 'ccd_session_mgmt',
  stop_session: 'ccd_session_mgmt',
  get_usage: 'ccd_session_mgmt', // read-only: plan limits (the usage card) and a session's context
};
const REFUSED_TOOLS = new Set(['delete_session', 'clear_session']);
/** Tools the launcher gate sees before (may deny / rewrite) and after (records) they run. */
const GATED_BEFORE = new Set(['start_session', 'set_session_title', 'unarchive_session']);
const GATED_AFTER = new Set(['start_session', 'archive_session', 'unarchive_session']);

const { configPath } = require('./paths.js');

/** Reads the config, creating it (port + random token, mode 0600) when missing. */
function loadConfig(file = configPath()) {
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    config = {};
  }
  let changed = false;
  if (typeof config.port !== 'number') {
    config.port = DEFAULT_PORT;
    changed = true;
  }
  if (typeof config.token !== 'string' || config.token.length < 32) {
    config.token = crypto.randomBytes(32).toString('hex');
    changed = true;
  }
  if (changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  }
  fs.chmodSync(file, 0o600);
  return config;
}

function tokenMatches(header, token) {
  const given = Buffer.from(String(header || '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(token);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

/** Runs the gate command with one hook JSON on stdin; resolves to its parsed stdout ({} when silent). */
function runGate(command, input, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!Array.isArray(command) || command.length === 0) return resolve(null);
    const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`gate exited ${code}: ${err.trim().slice(0, 500)}`));
      try {
        resolve(out.trim() === '' ? {} : JSON.parse(out.trim().split('\n').pop()));
      } catch {
        reject(new Error('gate printed something that is not JSON'));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

/** Hermes Generic-V2 signed webhook POST (same signature the September bridge used). */
async function postSigned(url, secret, payload, fetchImpl = fetch) {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-timestamp': ts,
      'x-webhook-signature-v2': signature,
      'x-request-id': crypto.randomUUID(),
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`CEO webhook answered ${response.status}`);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'body is not JSON'));
      }
    });
    request.on('error', reject);
  });
}

/**
 * Creates the request handler. `desktop` is the adapter onto Claude Desktop internals:
 *   listSessions() → [{id,title,state,parentId,lastActivityAt,model,effort,cwd}]
 *   sessionExists(id) → boolean
 *   callTool(server, tool, args, asSessionId) → result text (throws on refusal)
 *   wake(sessionId, text) → void
 */
function createHandler({ desktop, getConfig, log = () => {}, fetchImpl = fetch }) {
  async function runTool(as, tool, args) {
    if (REFUSED_TOOLS.has(tool)) throw new HttpError(403, `${tool} is not available through the bridge; deleting or clearing a session stays with the person at the keyboard`);
    const server = ALLOWED_TOOLS[tool];
    if (!server) throw new HttpError(400, `unknown or not allowed tool "${tool}"`);
    if (typeof as !== 'string' || !(await desktop.sessionExists(as))) throw new HttpError(404, `session "${as}" (as) not found`);
    let input = args && typeof args === 'object' ? args : {};
    const config = getConfig();
    const gate = Array.isArray(config.gate) && config.gate.length > 0 ? config.gate : null;
    const toolName = `mcp__${server}__${tool}`;
    const hook = (event, extra) => runGate(gate, { hook_event_name: event, tool_name: toolName, tool_input: input, vela_caller_id: as, ...extra });
    if (gate && GATED_BEFORE.has(tool)) {
      const verdict = await hook('PreToolUse', {});
      const out = (verdict && verdict.hookSpecificOutput) || {};
      if (out.permissionDecision === 'deny') throw new HttpError(403, out.permissionDecisionReason || 'refused by the launcher');
      if (out.updatedInput && typeof out.updatedInput === 'object') input = out.updatedInput;
    }
    let text;
    try {
      text = await desktop.callTool(server, tool, input, as);
    } catch (error) {
      if (gate && GATED_BEFORE.has(tool)) hook('PostToolUseFailure', { error: error instanceof Error ? error.message : String(error) }).catch((e) => log(`gate PostToolUseFailure failed: ${e.message}`));
      throw error;
    }
    if (gate && GATED_AFTER.has(tool)) hook('PostToolUse', { tool_response: text }).catch((error) => log(`gate PostToolUse failed: ${error.message}`));
    return text;
  }

  return async function handle(request, response) {
    const send = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(value));
    };
    try {
      const config = getConfig();
      if (!tokenMatches(request.headers.authorization, config.token)) throw new HttpError(401, 'missing or wrong bearer token');
      const url = new URL(request.url || '/', 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/v1/sessions') {
        return send(200, { sessions: await desktop.listSessions() });
      }
      if (request.method !== 'POST') throw new HttpError(404, 'not found');
      const body = await readBody(request);
      if (url.pathname === '/v1/tool') {
        const text = await runTool(body.as, body.tool, body.args);
        log(`tool ${body.tool} as ${body.as}`);
        return send(200, { ok: true, text });
      }
      if (url.pathname === '/v1/wake') {
        if (typeof body.session_id !== 'string' || typeof body.text !== 'string' || body.text.trim() === '') throw new HttpError(400, 'session_id and text are required');
        if (!(await desktop.sessionExists(body.session_id))) throw new HttpError(404, `session "${body.session_id}" not found`);
        await desktop.wake(body.session_id, body.text);
        log(`wake ${body.session_id}`);
        return send(200, { ok: true });
      }
      if (url.pathname === '/v1/ceo') {
        if (typeof body.text !== 'string' || body.text.trim() === '') throw new HttpError(400, 'text is required');
        const ceo = config.ceo || {};
        if (typeof ceo.url !== 'string' || typeof ceo.secret !== 'string') throw new HttpError(503, 'no CEO channel configured (ceo.url / ceo.secret in vela-bridge.json)');
        await postSigned(ceo.url, ceo.secret, { event_type: 'vela_desktop_message', from: String(body.from || 'unknown'), text: body.text, ts: new Date().toISOString() }, fetchImpl);
        log(`ceo message from ${body.from}`);
        return send(200, { ok: true });
      }
      throw new HttpError(404, 'not found');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : Number.isInteger(error && error.status) ? error.status : 500;
      if (status === 500) log(`error: ${error && error.stack ? error.stack : error}`);
      send(status, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/** Starts the server on 127.0.0.1 only. Returns the http.Server. */
function startTap({ desktop, file = configPath(), log = (line) => console.log(`[vela-bridge] ${line}`) } = {}) {
  let config = loadConfig(file);
  let loadedAt = Date.now();
  const getConfig = () => {
    if (Date.now() - loadedAt > 3000) {
      try {
        config = loadConfig(file);
      } catch (error) {
        log(`config reload failed: ${error.message}`);
      }
      loadedAt = Date.now();
    }
    return config;
  };
  const server = http.createServer(createHandler({ desktop, getConfig, log }));
  server.on('error', (error) => log(`server error: ${error.message}`));
  server.listen(config.port, '127.0.0.1', () => log(`listening on 127.0.0.1:${config.port}`));
  return server;
}

module.exports = { startTap, createHandler, loadConfig, runGate, postSigned, tokenMatches, ALLOWED_TOOLS, REFUSED_TOOLS };
