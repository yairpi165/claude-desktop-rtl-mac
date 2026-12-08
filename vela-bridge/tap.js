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
//   POST /v1/start {title, prompt, section_id?, via?, cwd?, model?, effort?}
//                                       open a TOP-LEVEL session (the CEO's direct report): start_session as
//                                       `via` (config `starter` when omitted, through the launcher gate),
//                                       detach_session to the top level, move_sessions into section_id
//   POST /v1/reparent {session_id, to_session_id|null}
//                                       Desktop's "Nest under" (display parent; null = un-nest), no cycles
//   POST /v1/section  {session_ids, section_id}
//                                       Desktop's "Move to section" (ccd_sidebar move_sessions; needs the app window)
// Turn-end watcher: when a top-level session whose title starts with `ceo.watchTitlePrefix`
// ("Vela OSS " by default) ends a turn, its last turn report goes to the CEO like /v1/ceo
// (from = title), with a stable x-request-id per turn so a retry is not a second message.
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
  detach_session: 'ccd_session_mgmt', // to the top level, or under another side-session parent (patch 21)
  list_sections: 'ccd_sidebar',
  move_sessions: 'ccd_sidebar',
};
const REFUSED_TOOLS = new Set(['delete_session', 'clear_session']);
/** Tools the launcher gate sees before (may deny / rewrite) and after (records) they run. */
const GATED_BEFORE = new Set(['start_session', 'set_session_title', 'unarchive_session']);
const GATED_AFTER = new Set(['start_session', 'archive_session', 'unarchive_session', 'detach_session']);
const SESSION_ID = /local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const REPORT_MAX = 1500;
const DEFAULT_WATCH_PREFIX = 'Vela OSS ';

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
async function postSigned(url, secret, payload, fetchImpl = fetch, requestId = crypto.randomUUID()) {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-timestamp': ts,
      'x-webhook-signature-v2': signature,
      'x-request-id': requestId,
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

  async function gateAfter(as, toolName, input, text) {
    const config = getConfig();
    const gate = Array.isArray(config.gate) && config.gate.length > 0 ? config.gate : null;
    if (!gate) return;
    runGate(gate, { hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: input, tool_response: text, vela_caller_id: as }).catch((error) => log(`gate PostToolUse failed: ${error.message}`));
  }

  async function reparent(sessionId, toId) {
    if (typeof sessionId !== 'string' || !(await desktop.sessionExists(sessionId))) throw new HttpError(404, `session "${sessionId}" not found`);
    if (toId !== null) {
      if (typeof toId !== 'string' || !(await desktop.sessionExists(toId))) throw new HttpError(404, `session "${toId}" (to_session_id) not found`);
      const parents = new Map((await desktop.listSessions()).map((s) => [s.id, s.parentId]));
      for (let at = toId, hops = 0; at; at = parents.get(at), hops++) {
        if (at === sessionId || hops > 1000) throw new HttpError(409, `moving ${sessionId} under ${toId} would make a loop`);
      }
    }
    try {
      await desktop.setDisplayParent(sessionId, toId);
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
    await gateAfter(sessionId, 'mcp__vela_bridge__reparent', { session_id: sessionId, to_session_id: toId }, 'done');
  }

  async function moveToSection(sessionIds, sectionId) {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0 || !sessionIds.every((id) => typeof id === 'string')) throw new HttpError(400, 'session_ids must list at least one session id');
    if (typeof sectionId !== 'string' || sectionId === '') throw new HttpError(400, 'section_id is required (a section id, or "sessions" for no section)');
    try {
      return await runTool(sessionIds[0], 'move_sessions', { session_ids: sessionIds, section_id: sectionId });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, `${error instanceof Error ? error.message : String(error)} (moving to a section needs the Claude window open)`);
    }
  }

  async function startTopLevel(body) {
    const config = getConfig();
    const via = typeof body.via === 'string' ? body.via : config.starter;
    if (typeof via !== 'string') throw new HttpError(400, 'no starter session: pass "via" or set "starter" (a session id) in vela-bridge.json');
    if (typeof body.title !== 'string' || typeof body.prompt !== 'string' || body.title.trim() === '' || body.prompt.trim() === '') throw new HttpError(400, 'title and prompt are required');
    const args = { initiation: 'user_asked', context: 'fresh', title: body.title, prompt: body.prompt, background: typeof body.background === 'string' ? body.background : `Opened through the Vela bridge for the Vela CEO. ${body.title} works by its role charter and reports at the end of every turn.` };
    for (const key of ['cwd', 'model', 'effort']) if (typeof body[key] === 'string') args[key] = body[key];
    const text = await runTool(via, 'start_session', args);
    const child = (text.match(SESSION_ID) || []).find((id) => id !== via);
    if (!child) throw new HttpError(502, `started, but no session id in Desktop's answer: ${text.slice(0, 300)}`);
    try {
      await runTool(via, 'detach_session', { session_id: child });
    } catch (error) {
      throw new HttpError(409, `started ${child} under ${via}, but moving it to the top level failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const warnings = [];
    if (typeof body.section_id === 'string' && body.section_id !== '') {
      try {
        await moveToSection([child], body.section_id);
      } catch (error) {
        warnings.push(`not filed into section ${body.section_id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { session_id: child, warnings };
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
      if (url.pathname === '/v1/start') {
        const result = await startTopLevel(body);
        log(`start top-level ${result.session_id}`);
        return send(200, { ok: true, ...result });
      }
      if (url.pathname === '/v1/reparent') {
        await reparent(body.session_id, body.to_session_id === undefined ? null : body.to_session_id);
        log(`reparent ${body.session_id} -> ${body.to_session_id ?? 'top'}`);
        return send(200, { ok: true });
      }
      if (url.pathname === '/v1/section') {
        const text = await moveToSection(body.session_ids, body.section_id);
        log(`section ${body.section_id} <- ${body.session_ids.length}`);
        return send(200, { ok: true, text });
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

/**
 * Watches turn ends: a session that was running and is now idle, top-level, not archived, whose
 * title starts with the prefix, gets its last turn report sent to the CEO channel. The first tick only
 * records states. A failed post is retried on the next ticks (3 tries) with the same request id.
 */
function createTurnWatcher({ desktop, getConfig, log = () => {}, fetchImpl = fetch }) {
  let previous = null;
  const pending = new Map(); // request id -> {payload, tries}
  const sent = new Set();
  async function flush(ceo) {
    for (const [id, item] of pending) {
      try {
        await postSigned(ceo.url, ceo.secret, item.payload, fetchImpl, id);
        pending.delete(id);
        sent.add(id);
        log(`turn end of ${item.payload.session_id} sent to the CEO`);
      } catch (error) {
        item.tries += 1;
        if (item.tries >= 3) {
          pending.delete(id);
          log(`turn end of ${item.payload.session_id} dropped after 3 tries: ${error.message}`);
        }
      }
    }
  }
  async function tick() {
    const config = getConfig();
    const ceo = config.ceo || {};
    const states = await desktop.turnStates();
    const before = previous;
    previous = new Map(states.map((s) => [s.id, s.running]));
    if (before === null || ceo.watch === false || typeof ceo.url !== 'string' || typeof ceo.secret !== 'string') return;
    const prefix = typeof ceo.watchTitlePrefix === 'string' ? ceo.watchTitlePrefix : DEFAULT_WATCH_PREFIX;
    for (const s of states) {
      if (!before.get(s.id) || s.running || s.state === 'archived' || s.parentId !== null || !s.title.startsWith(prefix)) continue;
      const id = crypto.createHash('sha256').update(`${s.id}:${s.lastActivityAt}:${s.lastTurnReport ?? ''}`).digest('hex').slice(0, 32);
      if (sent.has(id) || pending.has(id)) continue;
      const report = s.lastTurnReport ? s.lastTurnReport.slice(0, REPORT_MAX) : s.lastTurnStopped ? '(turn stopped, no report)' : '(turn ended, no report)';
      pending.set(id, { tries: 0, payload: { event_type: 'vela_desktop_message', kind: 'turn_end', session_id: s.id, from: s.title, text: report, ts: new Date().toISOString() } });
    }
    if (pending.size > 0) await flush(ceo);
    if (sent.size > 5000) sent.clear();
  }
  return { tick };
}

/** Starts the server on 127.0.0.1 only. Returns the http.Server. */
function startTap({ desktop, file = configPath(), log = (line) => console.log(`[vela-bridge] ${line}`), watchIntervalMs = 5000 } = {}) {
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
  if (typeof desktop.turnStates === 'function') {
    const watcher = createTurnWatcher({ desktop, getConfig, log });
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      watcher.tick().catch((error) => log(`turn watcher: ${error.message}`)).finally(() => (busy = false));
    }, watchIntervalMs);
    timer.unref();
    server.on('close', () => clearInterval(timer));
  }
  server.listen(config.port, '127.0.0.1', () => log(`listening on 127.0.0.1:${config.port}`));
  return server;
}

module.exports = { startTap, createHandler, createTurnWatcher, loadConfig, runGate, postSigned, tokenMatches, ALLOWED_TOOLS, REFUSED_TOOLS };
