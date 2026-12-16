'use strict';
// Vela bridge tap: runs inside Claude Desktop's main process (copied into .vite/build by
// vela-bridge.sh) and serves a loopback HTTP API so an outside process (the Vela CEO in Hermes,
// the Vela dispatcher) can drive Code-tab sessions with Desktop's own session tools.
//
//   GET  /v1/sessions                   sessions with state, parent, model
//   POST /v1/tool  {as, tool, args}     run one Desktop session tool AS session `as` (a manager):
//                                       start_session from `as` makes a real child of `as`
//   POST /v1/wake  {session_id, text}   send a message into a session (wakes it when idle)
//   POST /v1/ceo   {from, text}         forward a message to the CEO's Vela conversation (VELA-640 inbound
//                                       route when `ceo.inbound` is set, see inbound.js; else Hermes webhook)
//   POST /v1/start {title, prompt, section_id?, cwd?, model?, effort?, via?}
//                                       open a TOP-LEVEL session (the CEO's direct report) the way the
//                                       sidebar does (session patch 22), gated by the launcher as caller
//                                       `ceo.callerId`, titled, then filed into section_id. Fallback when the
//                                       build has no capture: start_session as `via` / config `starter`,
//                                       detach_session to the top level, move_sessions (the launcher keeps
//                                       `via` as the registry parent: that session reports to `via`, and
//                                       the turn watcher relays it only when `via` is `ceo.callerId`)
//   POST /v1/reparent {session_id, to_session_id|null}
//                                       Desktop's "Nest under" (display parent; null = un-nest), no cycles
//   POST /v1/section  {session_ids, section_id}
//                                       Desktop's "Move to section" (ccd_sidebar move_sessions; needs the app window)
//   GET  /v1/permissions             open permission prompts of the company CEO's lineage (dispatcher only)
//   POST /v1/permissions/respond {sessionId, requestId, decision, approval}  answer one prompt, only with
//                                       Yair's phone signature over that exact prompt (permissions.js)
// Turn-end watcher: when a top-level session the CEO opened directly (launcher registry: its newest open
// entry has parent `ceo.callerId`; never a CEO entry; a session nested under one of its reports has a
// Desktop manager and is not relayed, also after a detach) ends a turn, its last turn
// report goes to the CEO like /v1/ceo (from = title), with a stable x-request-id per turn so a retry
// is not a second message. Without `ceo.callerId` or a readable registry nothing is relayed.
// With `ceo.inbound` set, turn ends and /v1/ceo go through the persistent outbox to the Vela Bridge
// inbound route (inbound.js: same key until a 200, nothing lost silently, no LLM on the way).
//
// Auth: `Authorization: Bearer <token>`; port and token live in
// ~/Library/Application Support/Claude/vela-bridge.json (mode 0600, created on first start).
// Deleting or clearing sessions is never offered (it stays with the person at the keyboard).
// start_session passes the launcher gate first (the command and the registry path are compiled into the
// installed build, install-paths.js; config keys `gate` and `ceo.registryFile` are ignored), with the same
// hook JSON a Claude Code PreToolUse/PostToolUse hook gets, plus `vela_caller_id`.

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const permissions = require('./permissions.js');
const { createInboundOutbox, inboundConfigured } = require('./inbound.js');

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
/**
 * The gate command and the launcher registry come from values compiled into the installed build
 * (`install-paths.js`, see paths.js), never from the live config.
 */
/** The compiled-in path keys a config still holds (gate, ceo.registryFile). */
function ignoredPathKeys(config) {
  const keys = [];
  if (config && config.gate !== undefined) keys.push('gate');
  if (config && config.ceo && config.ceo.registryFile !== undefined) keys.push('ceo.registryFile');
  return keys;
}

/**
 * Session ids in the CEO's lineage: open launcher-registry entries whose parent chain reaches `callerId`
 * (opened by the CEO, or nested under one of its reports). CEO entries are never in it, so neither the
 * Hermes CEO nor a Desktop CEO session is relayed to itself.
 */
function ceoLineage(registry, callerId) {
  const open = new Map();
  for (const entry of (registry && Array.isArray(registry.sessions) ? registry.sessions : [])) {
    if (entry && entry.state === 'open' && typeof entry.id === 'string') open.set(entry.id, entry);
  }
  const lineage = new Set();
  for (const [id, entry] of open) {
    if (entry.kind === 'ceo') continue;
    const seen = new Set([id]);
    for (let parent = entry.parentId; typeof parent === 'string' && parent !== ''; parent = (open.get(parent) || {}).parentId) {
      if (parent === callerId) {
        lineage.add(id);
        break;
      }
      if (seen.has(parent) || !open.has(parent)) break;
      seen.add(parent);
    }
  }
  return lineage;
}

/**
 * Session ids the CEO opened directly: per id the newest open launcher-registry entry (by `openedAt`, a later
 * line on a tie, no `openedAt` counts as oldest), kept when its parent is `callerId` and it is not a CEO entry.
 * Like the repo spool's rule (vela-oss `reportOnStop.ts` `hermesParent`), but open entries only and the parent
 * must be this `callerId`; where the two disagree exactly one of them sends (the spool fingerprint skip covers
 * both). The turn watcher relays only these: a session nested under one of them (registry parent = that report),
 * or one a report opened through `/v1/start` `via`, has a Desktop manager it reports to, also after a detach.
 */
function ceoDirectReports(registry, callerId) {
  const newest = new Map();
  for (const entry of (registry && Array.isArray(registry.sessions) ? registry.sessions : [])) {
    if (!entry || entry.state !== 'open' || typeof entry.id !== 'string') continue;
    const at = typeof entry.openedAt === 'string' ? entry.openedAt : '';
    const kept = newest.get(entry.id);
    if (kept === undefined || at >= (typeof kept.openedAt === 'string' ? kept.openedAt : '')) newest.set(entry.id, entry);
  }
  const direct = new Set();
  for (const [id, entry] of newest) {
    if (entry.kind !== 'ceo' && entry.parentId === callerId) direct.add(id);
  }
  return direct;
}

/**
 * Open registry entries of kind `ceo` other than `callerId`: the backup Desktop CEO the company CEO may
 * wake (`/v1/wake` only). They stay out of the lineage, so their turns are never relayed to the CEO.
 */
function ceoPeers(registry, callerId) {
  const peers = new Set();
  for (const entry of (registry && Array.isArray(registry.sessions) ? registry.sessions : [])) {
    if (entry && entry.state === 'open' && entry.kind === 'ceo' && typeof entry.id === 'string' && entry.id !== callerId) peers.add(entry.id);
  }
  return peers;
}

function readRegistryFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const { configPath, compiledPaths } = require('./paths.js');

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
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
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
/** The dispatcher's own secret, next to the bridge config: `vela-bridge-dispatcher.token` (0600). */
function dispatcherSecretPath(configFile) {
  return path.join(path.dirname(configFile), 'vela-bridge-dispatcher.token');
}

/** Creates the dispatcher secret (random, 0600) when it is missing; never overwrites one. */
function ensureDispatcherSecret(configFile) {
  const file = dispatcherSecretPath(configFile);
  try {
    fs.writeFileSync(file, `${crypto.randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (!error || error.code !== 'EEXIST') throw error;
  }
  return file;
}

/** The secret, or null when the file is missing, empty or not 0600 (then nobody is exempt). */
function readDispatcherSecret(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return null;
    const value = fs.readFileSync(file, 'utf8').trim();
    return value === '' ? null : value;
  } catch {
    return null;
  }
}

// Read-only session tools any caller may run as any session.
const READ_ONLY_TOOLS = new Set(['get_usage', 'list_sessions', 'get_session', 'list_sections']);

/**
 * Caller scope: a request that does not prove it is the dispatcher (`x-vela-caller: dispatcher` AND
 * `x-vela-dispatcher-secret` equal, in constant time, to the 0600 dispatcher secret file) acts for the CEO (`ceo.callerId`),
 * so the sessions it acts as or on (`/v1/tool` as + args.session_id, `/v1/wake`, `/v1/start` via,
 * `/v1/reparent`, `/v1/section`) must be in the CEO's registry lineage. The company CEO's lineage is its
 * whole registered tree; the Lab CEO's is its probes. A wake (`/v1/wake`, nothing else) may also reach
 * another open CEO entry (`ceoPeers`: the backup Desktop CEO). Without `ceo.callerId` nothing is scoped (no CEO
 * uses the bridge). The header alone exempts nothing. Residual risk: any process of the same user can read
 * the secret file (accepted, step-6 security row).
 */
function isDispatcher(headers, secret) {
  return headers['x-vela-caller'] === 'dispatcher' && typeof secret === 'string' && secret !== '' && tokenMatches(headers['x-vela-dispatcher-secret'], secret);
}

function scopeCheck(config, headers, readRegistry, dispatcherSecret, registryFile) {
  const ceo = config.ceo || {};
  if (isDispatcher(headers, dispatcherSecret()) || typeof ceo.callerId !== 'string' || ceo.callerId === '') return () => {};
  let lineage;
  let peers;
  return (id, what, { peerCeo = false } = {}) => {
    if (id === undefined || id === null) return;
    if (lineage === undefined) {
      try {
        const registry = readRegistry(registryFile);
        lineage = ceoLineage(registry, ceo.callerId);
        peers = ceoPeers(registry, ceo.callerId);
      } catch (error) {
        throw new HttpError(403, `${what} refused: the launcher registry is unreadable (${error.message})`);
      }
    }
    if (typeof id === 'string' && peerCeo && peers.has(id)) return;
    if (typeof id !== 'string' || !lineage.has(id)) throw new HttpError(403, `${what} refused: ${id} is not in the lineage of ${ceo.callerId}`);
  };
}

function createHandler({ desktop, getConfig, log = () => {}, fetchImpl = fetch, outbox = null, readRegistry = readRegistryFile, dispatcherSecret = () => null, pin = permissions.compiledPin(), now = Date.now, paths = compiledPaths() }) {
  /** The gate command of the installed build (null: no gate, tests only). */
  const gateOf = () => (Array.isArray(paths.gate) && paths.gate.length > 0 ? paths.gate : null);
  /** Signed approvals already applied (the prompt id in the payload also makes each one single-use). */
  const usedApprovals = new Set();
  /** The pin is compiled into the build (approval-pin.js); the config cannot name another key file. */
  const pinned = permissions.checkPin(pin);
  /**
   * The sessions whose prompts may be listed and answered: the company CEO's lineage (compiled root, the
   * compiled registry; `ceo.callerId` / `ceo.registryFile` do not widen it). Unreadable registry → none.
   */
  let registryError = null;
  const companyLineage = () => {
    try {
      const lineage = ceoLineage(readRegistry(paths.registry), permissions.COMPANY_CEO_ID);
      if (registryError !== null) log('permission prompts: launcher registry readable again');
      registryError = null;
      return lineage;
    } catch (error) {
      if (registryError !== error.message) log(`permission prompts: launcher registry unreadable (${error.message}); none listed or answered`);
      registryError = error.message;
      return new Set();
    }
  };
  async function runTool(as, tool, args) {
    if (REFUSED_TOOLS.has(tool)) throw new HttpError(403, `${tool} is not available through the bridge; deleting or clearing a session stays with the person at the keyboard`);
    const server = ALLOWED_TOOLS[tool];
    if (!server) throw new HttpError(400, `unknown or not allowed tool "${tool}"`);
    if (typeof as !== 'string' || !(await desktop.sessionExists(as))) throw new HttpError(404, `session "${as}" (as) not found`);
    let input = args && typeof args === 'object' ? args : {};
    const gate = gateOf();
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
    const gate = gateOf();
    if (!gate) return;
    runGate(gate, { hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: input, tool_response: text, vela_caller_id: as }).catch((error) => log(`gate PostToolUse failed: ${error.message}`));
  }

  async function reparent(sessionId, toId) {
    if (typeof sessionId !== 'string' || !(await desktop.sessionExists(sessionId))) throw new HttpError(404, `session "${sessionId}" not found`);
    const sessions = await desktop.listSessions();
    const self = sessions.find((s) => s.id === sessionId) || {};
    if (toId === null && !self.displayParentId && self.lineageParentId) throw new HttpError(409, `${sessionId} is a side session of ${self.lineageParentId}, not nested by "Nest under"; its parent detaches it (detach_session)`);
    if (toId !== null) {
      if (typeof toId !== 'string' || !(await desktop.sessionExists(toId))) throw new HttpError(404, `session "${toId}" (to_session_id) not found`);
      if ((sessions.find((s) => s.id === toId) || {}).state === 'archived') throw new HttpError(409, `session ${toId} is archived; nest under an open session`);
      const parents = new Map(sessions.map((s) => [s.id, s.parentId]));
      for (let at = toId, hops = 0; at; at = parents.get(at), hops++) {
        if (at === sessionId || hops > 1000) throw new HttpError(409, `moving ${sessionId} under ${toId} would make a loop`);
      }
    }
    try {
      await desktop.setDisplayParent(sessionId, toId);
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
    // Un-nesting to the top level makes the session a direct report of the CEO that drives the bridge.
    const config = getConfig();
    const caller = toId === null && config.ceo && typeof config.ceo.callerId === 'string' ? config.ceo.callerId : sessionId;
    await gateAfter(caller, 'mcp__vela_bridge__reparent', { session_id: sessionId, to_session_id: toId }, 'done');
  }

  async function moveToSection(sessionIds, sectionId) {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0 || !sessionIds.every((id) => typeof id === 'string')) throw new HttpError(400, 'session_ids must list at least one session id');
    if (typeof sectionId !== 'string' || sectionId === '') throw new HttpError(400, 'section_id is required (a section id, or "sessions" for no section)');
    try {
      return await runTool(sessionIds[0], 'move_sessions', { session_ids: sessionIds, section_id: sectionId });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, `Desktop did not move it: ${error instanceof Error ? error.message : String(error)} (section moves also need the Claude window open)`);
    }
  }

  async function fileInto(sessionId, sectionId, warnings) {
    if (typeof sectionId !== 'string' || sectionId === '') return;
    try {
      await moveToSection([sessionId], sectionId);
    } catch (error) {
      warnings.push(`not filed into section ${sectionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The direct path: launcher gate as the CEO caller, the sidebar's own start, the launcher's title. */
  async function startDirect(body, callerId) {
    const gate = gateOf();
    // cwd, model and effort go to the gate too: the launcher refuses a start without a folder or a model (P1.5).
    let input = { title: body.title, prompt: body.prompt, initiation: 'user_asked' };
    for (const key of ['cwd', 'model', 'effort']) if (typeof body[key] === 'string') input[key] = body[key];
    const hook = (event, extra) => runGate(gate, { hook_event_name: event, tool_name: 'mcp__ccd_session__start_session', tool_input: input, vela_caller_id: callerId, ...extra });
    if (gate) {
      const verdict = await hook('PreToolUse', {});
      const out = (verdict && verdict.hookSpecificOutput) || {};
      if (out.permissionDecision === 'deny') throw new HttpError(403, out.permissionDecisionReason || 'refused by the launcher');
      if (out.updatedInput && typeof out.updatedInput === 'object') input = { ...input, ...out.updatedInput };
    }
    let sessionId;
    try {
      sessionId = await desktop.startTopLevel({ cwd: typeof input.cwd === 'string' ? input.cwd : '~', message: input.prompt, model: input.model, effort: input.effort });
      await desktop.setTitle(sessionId, input.title);
    } catch (error) {
      if (gate) await hook('PostToolUseFailure', { error: error instanceof Error ? error.message : String(error) }).catch((e) => log(`gate PostToolUseFailure failed: ${e.message}`));
      throw error;
    }
    if (gate) hook('PostToolUse', { tool_response: `Started session ${sessionId} ("${input.title}").` }).catch((e) => log(`gate PostToolUse failed: ${e.message}`));
    const warnings = [];
    await fileInto(sessionId, body.section_id, warnings);
    return { session_id: sessionId, title: input.title, path: 'direct', warnings };
  }

  async function startTopLevel(body, inScope = () => {}) {
    const config = getConfig();
    if (typeof body.title !== 'string' || typeof body.prompt !== 'string' || body.title.trim() === '' || body.prompt.trim() === '') throw new HttpError(400, 'title and prompt are required');
    const callerId = config.ceo && typeof config.ceo.callerId === 'string' ? config.ceo.callerId : null;
    if (typeof desktop.startTopLevel === 'function' && callerId && typeof body.via !== 'string') {
      try {
        return await startDirect(body, callerId);
      } catch (error) {
        if (!(error && error.noCapture) || typeof config.starter !== 'string') throw error;
        log(`direct start unavailable (${error.message}); falling back to the starter session`);
      }
    }
    const via = typeof body.via === 'string' ? body.via : config.starter;
    if (typeof via !== 'string') throw new HttpError(400, 'cannot open a top-level session: set ceo.callerId (the CEO\'s launcher id, direct path) or "starter" (a session id), or pass "via"');
    // The gate judges `via`, not ceo.callerId, so a scoped caller may start only through a session in its lineage.
    inScope(via, typeof body.via === 'string' ? 'start via' : 'start via the starter');
    const args = { initiation: 'user_asked', context: 'fresh', title: body.title, prompt: body.prompt, background: typeof body.background === 'string' ? body.background : `Opened through the Vela bridge for the Vela CEO. ${body.title} works by its role charter and reports at the end of every turn.` };
    for (const key of ['cwd', 'model', 'effort']) if (typeof body[key] === 'string') args[key] = body[key];
    const text = await runTool(via, 'start_session', args);
    // Desktop answers `Started session "<title>" (session_id: local_…)`; a title may itself hold an id.
    const named = /session_id:\s*(local_[0-9a-f-]{36})/.exec(text);
    const child = named ? named[1] : (text.match(SESSION_ID) || []).find((id) => id !== via);
    if (!child) throw new HttpError(502, `started, but no session id in Desktop's answer: ${text.slice(0, 300)}`);
    try {
      await runTool(via, 'detach_session', { session_id: child });
    } catch (error) {
      throw new HttpError(409, `started ${child} under ${via}, but moving it to the top level failed: ${error instanceof Error ? error.message : String(error)}`, { session_id: child, nested_under: via });
    }
    const warnings = [];
    await fileInto(child, body.section_id, warnings);
    return { session_id: child, path: 'starter', warnings };
  }

  /**
   * Senders. The bridge knows one thing about a caller: which credential it proved (the dispatcher secret, or
   * only the bridge token, which is scoped to the CEO's lineage). Text it delivers into a session (`/v1/wake`,
   * `/v1/tool send_message`) starts with that credential, `[bridge: dispatcher]` or `[bridge: bridge token]`;
   * only that leading stamp is the bridge's, anything after it is the caller's text. A `/v1/ceo` `from` is the
   * caller's claim: shown as written for the dispatcher, else as `unverified: <claim>` (marker first, so no cut
   * can drop it). Which session sent something is not proven until each caller has its own credential.
   */
  const callerStamp = (caller) => `[bridge: ${caller}]`;
  const ceoSender = (caller, from) => {
    const claimed = String(from || 'unknown')
      .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
      .replace(/[[\]]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const name = caller === 'dispatcher' ? claimed || 'unknown' : `unverified: ${claimed || 'unknown'}`;
    return [...name].slice(0, 100).join(''); // whole characters, within the inbound route's source limit
  };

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
      if (url.pathname === '/v1/permissions' || url.pathname === '/v1/permissions/respond') {
        if (!isDispatcher(request.headers, dispatcherSecret())) throw new HttpError(403, 'permission prompts are the dispatcher\'s only');
        if (typeof desktop.pendingPermissions !== 'function') throw new HttpError(503, 'permission prompts are not available in this build');
        const company = (prompts) => {
          const lineage = companyLineage();
          return (Array.isArray(prompts) ? prompts : []).filter((p) => p && lineage.has(p.sessionId));
        };
        if (request.method === 'GET' && url.pathname === '/v1/permissions') return send(200, { prompts: company(await desktop.pendingPermissions()) });
        if (request.method !== 'POST' || url.pathname !== '/v1/permissions/respond') throw new HttpError(404, 'not found');
        const body = await readBody(request);
        const prompt = (await desktop.pendingPermissions()).find((p) => p.sessionId === body.sessionId && p.requestId === body.requestId);
        if (!prompt) throw new HttpError(404, 'that prompt is no longer open');
        if (company([prompt]).length === 0) {
          // Same answer as an absent prompt (the list hides it too); the reason goes to the log only.
          log(`permission answer refused for ${prompt.sessionId}/${prompt.requestId}: not in the company CEO's lineage`);
          throw new HttpError(404, 'that prompt is no longer open');
        }
        const why = permissions.refusal({ approval: body.approval, decision: body.decision, prompt, pin: pinned, now: now(), used: usedApprovals });
        if (why !== null) {
          log(`permission answer refused for ${prompt.sessionId}/${prompt.requestId}: ${why}`);
          throw new HttpError(403, `refused: ${why}`);
        }
        usedApprovals.add(body.approval.requestId.toLowerCase());
        await desktop.respondPermission(prompt.requestId, body.decision);
        log(`permission ${body.decision} for ${prompt.sessionId}/${prompt.requestId} (${prompt.toolName}), signed on the phone`);
        return send(200, { ok: true });
      }
      if (request.method !== 'POST') throw new HttpError(404, 'not found');
      const body = await readBody(request);
      const caller = isDispatcher(request.headers, dispatcherSecret()) ? 'dispatcher' : 'bridge token';
      const inScope = scopeCheck(config, request.headers, readRegistry, dispatcherSecret, paths.registry);
      if (url.pathname === '/v1/tool' && !READ_ONLY_TOOLS.has(body.tool)) {
        inScope(body.as, `${body.tool} as`);
        if (body.args && typeof body.args === 'object') {
          inScope(body.args.session_id, `${body.tool} on`);
          inScope(body.args.to_session_id, `${body.tool} to`);
          if ('session_ids' in body.args) for (const id of Array.isArray(body.args.session_ids) ? body.args.session_ids : [body.args.session_ids]) inScope(id, `${body.tool} on`);
        }
      }
      if (url.pathname === '/v1/wake') inScope(body.session_id, 'wake of', { peerCeo: true });
      if (url.pathname === '/v1/reparent') {
        inScope(body.session_id, 'reparent of');
        inScope(body.to_session_id, 'reparent to');
      }
      if (url.pathname === '/v1/section') for (const id of Array.isArray(body.session_ids) ? body.session_ids : []) inScope(id, 'section move of');
      if (url.pathname === '/v1/tool') {
        const args = body.tool === 'send_message' && body.args && typeof body.args.message === 'string' ? { ...body.args, message: `${callerStamp(caller)} ${body.args.message}` } : body.args;
        const text = await runTool(body.as, body.tool, args);
        log(`tool ${body.tool} as ${body.as}`);
        return send(200, { ok: true, text });
      }
      if (url.pathname === '/v1/wake') {
        if (typeof body.session_id !== 'string' || typeof body.text !== 'string' || body.text.trim() === '') throw new HttpError(400, 'session_id and text are required');
        if (!(await desktop.sessionExists(body.session_id))) throw new HttpError(404, `session "${body.session_id}" not found`);
        // The bridge names the credential it checked; text after it is the caller's own (it may carry a [from …] label).
        await desktop.wake(body.session_id, `${callerStamp(caller)} ${body.text}`);
        log(`wake ${body.session_id}`);
        return send(200, { ok: true });
      }
      if (url.pathname === '/v1/start') {
        const result = await startTopLevel(body, inScope);
        log(`start top-level ${result.session_id}`);
        return send(200, { ok: true, ...result });
      }
      if (url.pathname === '/v1/reparent') {
        if (!('to_session_id' in body)) throw new HttpError(400, 'to_session_id is required (a session id, or null to un-nest)');
        await reparent(body.session_id, body.to_session_id);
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
        if (inboundConfigured(ceo)) {
          if (!outbox) throw new HttpError(503, 'the inbound outbox is not running');
          const key = typeof body.idempotency_key === 'string' ? body.idempotency_key : `ceo-msg:${crypto.randomUUID()}`;
          let queued;
          try {
            queued = outbox.enqueue({ key, source: ceoSender(caller, body.from), text: body.text });
          } catch (error) {
            throw new HttpError(400, error.message);
          }
          await outbox.flush();
          const delivered = !outbox.pending().some((item) => item.key === key);
          log(`ceo message from ${ceoSender(caller, body.from)}: ${delivered ? 'admitted' : 'queued'}`);
          return send(200, { ok: true, status: delivered ? 'admitted' : 'queued', idempotency_key: key, duplicate: !queued });
        }
        if (typeof ceo.url !== 'string' || typeof ceo.secret !== 'string') throw new HttpError(503, 'no CEO channel configured (ceo.inbound, or ceo.url / ceo.secret in vela-bridge.json)');
        await postSigned(ceo.url, ceo.secret, { event_type: 'vela_desktop_message', from: ceoSender(caller, body.from), text: body.text, ts: new Date().toISOString() }, fetchImpl);
        log(`ceo message from ${ceoSender(caller, body.from)}`);
        return send(200, { ok: true });
      }
      throw new HttpError(404, 'not found');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : Number.isInteger(error && error.status) ? error.status : 500;
      if (status === 500) log(`error: ${error && error.stack ? error.stack : error}`);
      send(status, { ok: false, error: error instanceof Error ? error.message : String(error), ...(error instanceof HttpError ? error.extra : {}) });
    }
  };
}

/** A repo stamp older than this before a turn end's activity never counts for that turn. */
const SPOOLED_MAX_AGE_MS = 5 * 60 * 1000;

/** The vela-oss report fingerprint (`textFingerprint` in tooling/runtime/ceoReports.ts): sha256 of the whitespace-collapsed, trimmed text, 32 hex. */
function reportFingerprint(text) {
  return crypto.createHash('sha256').update(String(text).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 32);
}

/**
 * Newest spooled report per Desktop session: `<statusDir>/*.json`, written by the vela-oss report-on-stop hook on
 * every stop (`desktop_session` = the `local_…` id, `at` = ISO time). Only a stop that spooled its CEO report
 * carries `spooled` (the report key) and `spooled_text` (its fingerprint); files without them are ignored. The
 * bridge only reads these files. A missing folder or a bad file yields nothing for it: never throws.
 */
function readStopStamps(statusDir) {
  const stamps = new Map();
  let names = [];
  try {
    names = fs.readdirSync(statusDir).filter((name) => name.endsWith('.json'));
  } catch {
    return stamps;
  }
  for (const name of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(statusDir, name), 'utf8'));
      const at = raw && typeof raw.at === 'string' ? Date.parse(raw.at) : NaN;
      if (!raw || typeof raw.desktop_session !== 'string' || typeof raw.spooled !== 'string' || typeof raw.spooled_text !== 'string' || !Number.isFinite(at)) continue;
      const known = stamps.get(raw.desktop_session);
      if (!known || known.at < at) stamps.set(raw.desktop_session, { at, fingerprint: raw.spooled_text, key: raw.spooled });
    } catch {
      // unreadable or half-written: no stamp from this file
    }
  }
  return stamps;
}

/**
 * Watches turn ends. A session counts when it is not a side session of anyone (no live spawn lineage;
 * Desktop already reports side sessions to their parent), is not archived, is a direct report of the CEO
 * (`ceoDirectReports`, registry read when a turn end is seen; the lineage only names the skipped ones in a log
 * line) and, when `ceo.watchTitlePrefix` is set, its
 * title starts with it. A turn end = the session is idle and its last activity differs from the last one handled
 * (seeded when the session is first seen, unless it is idle with activity after the previous successful read:
 * a new session whose first turn ended between two reads), so short turns between ticks and queued follow-ups are not
 * missed. The report is the session's last turn report (transcript). Desktop also moves the activity of an idle
 * session without a new turn, and the transcript's last report is then the old one: a report equal to the last
 * one relayed for that session is not relayed again, and the request id is session + report fingerprint, so a
 * retry or a restart can never turn one report into two. A failed post is retried on the
 * next ticks (3 tries) with the same request id. Nothing is read while no CEO channel is configured,
 * and a failing Desktop read backs off for a minute.
 * A turn the vela-oss repo already sends is skipped (plan item 0a-10): its report-on-stop hook spools every turn's
 * last message of a Hermes CEO's direct report and the dispatcher sends each one under its own key, so a relay here
 * would be a second copy. The proof is the session's newest spooled stamp (`spooled_text`) equal to the fingerprint
 * of the report about to be relayed, stamped at most SPOOLED_MAX_AGE_MS before the turn's activity. Anything else
 * (no stamp, a failed spool, a session outside the repo, a turn the hook missed in a burst) relays as before.
 */
function createTurnWatcher({ desktop, getConfig, log = () => {}, fetchImpl = fetch, readRegistry = readRegistryFile, outbox = null, now = Date.now, paths = compiledPaths(), statusDir = path.join(path.dirname(paths.registry), 'status') }) {
  // session id -> last activity handled; with the outbox it starts from the persisted map (restart safe)
  const handled = new Map(outbox ? Object.entries(outbox.seen()) : []);
  // A session first seen idle whose last activity is after the previous successful read appeared and ended its
  // first turn between two reads (a fast probe): that is a turn end, not a seed. The first read seeds everything.
  let lastReadAt = null;
  // session id -> activity seen idle once and not yet confirmed by the next read
  const settling = new Map();
  const markHandled = (id, activity) => {
    handled.set(id, activity);
    if (outbox) outbox.setSeen(id, activity);
  };
  // session id -> fingerprint of the last report relayed (persisted with the outbox)
  const relayed = new Map(outbox && typeof outbox.relayed === 'function' ? Object.entries(outbox.relayed()) : []);
  const markRelayed = (id, fingerprint) => {
    relayed.set(id, fingerprint);
    if (outbox && typeof outbox.setRelayed === 'function') outbox.setRelayed(id, fingerprint);
  };
  const pending = new Map(); // request id -> {payload, tries}
  let skip = 0;
  async function flush(ceo) {
    for (const [id, item] of pending) {
      try {
        await postSigned(ceo.url, ceo.secret, item.payload, fetchImpl, id);
        pending.delete(id);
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
    const ceo = getConfig().ceo || {};
    const inbound = outbox !== null && inboundConfigured(ceo);
    if (inbound) await outbox.flush(); // retries are due even while Desktop reads fail
    if (ceo.watch === false || (!inbound && (typeof ceo.url !== 'string' || typeof ceo.secret !== 'string'))) return;
    if (skip > 0) {
      skip -= 1;
      return;
    }
    let states;
    const readAt = now();
    try {
      states = await desktop.turnStates();
    } catch (error) {
      skip = 12;
      throw error;
    }
    const since = lastReadAt;
    lastReadAt = readAt;
    const prefix = typeof ceo.watchTitlePrefix === 'string' ? ceo.watchTitlePrefix : '';
    let stamps; // read once per tick, only when a confirmed turn end needs it
    const spooledByRepo = (id, activity, report) => {
      if (stamps === undefined) stamps = readStopStamps(statusDir);
      const at = typeof activity === 'number' ? activity : Date.parse(activity);
      const stamp = stamps.get(id);
      return Number.isFinite(at) && stamp !== undefined && stamp.at >= at - SPOOLED_MAX_AGE_MS && stamp.fingerprint === reportFingerprint(report);
    };
    let direct; // read once per tick, only when a confirmed turn end needs it
    let lineage;
    const isDirectReport = (id) => {
      if (direct === undefined) {
        direct = new Set();
        lineage = new Set();
        if (typeof ceo.callerId !== 'string' || ceo.callerId === '') {
          log('turn watcher: no ceo.callerId; turn ends are not relayed');
        } else {
          try {
            const registry = readRegistry(paths.registry);
            direct = ceoDirectReports(registry, ceo.callerId);
            lineage = ceoLineage(registry, ceo.callerId);
          } catch (error) {
            log(`turn watcher: launcher registry unreadable (${error.message}); turn ends are not relayed`);
          }
        }
      }
      if (direct.has(id)) return true;
      if (lineage.has(id)) log(`turn end of ${id}: not a direct report of ${ceo.callerId} (its manager gets its reports), not relayed`);
      return false;
    };
    for (const s of states) {
      const activity = String(s.activity ?? s.lastActivityAt ?? '');
      if (!handled.has(s.id)) {
        const at = typeof s.activity === 'number' ? s.activity : Date.parse(activity);
        if (s.running || since === null || !Number.isFinite(at) || at < since) {
          markHandled(s.id, activity);
          continue;
        }
      }
      if (s.running) {
        settling.delete(s.id);
        continue;
      }
      if (handled.get(s.id) === activity) continue;
      // A wake bumps the activity of an idle session before it shows running: only an idle state with the same
      // new activity on two reads in a row is a turn end, else the old report would go again under a new key.
      if (settling.get(s.id) !== activity) {
        settling.set(s.id, activity);
        continue;
      }
      settling.delete(s.id);
      markHandled(s.id, activity);
      if (s.state === 'archived' || s.lineageParentId || !s.title.startsWith(prefix) || !isDirectReport(s.id)) continue;
      const report = (await desktop.turnReport(s.id).catch(() => null)) || (s.lastTurnStopped ? '(turn stopped, no report)' : '(turn ended, no report)');
      if (spooledByRepo(s.id, s.activity ?? s.lastActivityAt, report)) {
        log(`turn end of ${s.id}: sent by the repo spool, not relayed`);
        continue;
      }
      const fingerprint = crypto.createHash('sha256').update(report).digest('hex').slice(0, 32);
      if (relayed.get(s.id) === fingerprint) {
        log(`turn end of ${s.id}: same report as the last one relayed, not sent again`);
        continue;
      }
      markRelayed(s.id, fingerprint);
      const id = crypto.createHash('sha256').update(`${s.id}:${fingerprint}`).digest('hex').slice(0, 32);
      if (inbound) {
        if (outbox.enqueue({ key: id, source: s.title, text: report })) log(`turn end of ${s.id} queued for the CEO`);
        continue;
      }
      const text = report.slice(0, REPORT_MAX);
      if (!pending.has(id)) pending.set(id, { tries: 0, payload: { event_type: 'vela_desktop_message', kind: 'turn_end', session_id: s.id, from: s.title, text, ts: new Date().toISOString() } });
    }
    if (inbound) {
      outbox.saveSeen();
      await outbox.flush();
    } else if (pending.size > 0) await flush(ceo);
  }
  return { tick };
}

/** Starts the server on 127.0.0.1 only. Returns the http.Server. */
function startTap({ desktop, file = configPath(), log = (line) => console.log(`[vela-bridge] ${line}`), watchIntervalMs = 5000, stateDir, fetchImpl = fetch, paths = compiledPaths() } = {}) {
  let config = loadConfig(file);
  let loadedAt = Date.now();
  // One line, once: a config that still names the gate or the registry (the values are not used).
  let ignoredLogged = false;
  const logIgnored = () => {
    const keys = ignoredPathKeys(config);
    if (ignoredLogged || keys.length === 0) return;
    ignoredLogged = true;
    log(`config key ${keys.join(', ')} ignored (compiled at install)`);
  };
  logIgnored();
  const getConfig = () => {
    if (Date.now() - loadedAt > 3000) {
      try {
        config = loadConfig(file);
        logIgnored();
      } catch (error) {
        log(`config reload failed: ${error.message}`);
      }
      loadedAt = Date.now();
    }
    return config;
  };
  let outbox = null;
  try {
    outbox = createInboundOutbox({ getCeo: () => getConfig().ceo || {}, ...(stateDir ? { stateDir } : {}), fetchImpl, log });
  } catch (error) {
    log(`inbound outbox not started: ${error.message}`);
  }
  let secretFile = null;
  try {
    secretFile = ensureDispatcherSecret(file);
  } catch (error) {
    log(`dispatcher secret not created: ${error.message}; dispatcher calls are scoped like the CEO's`);
  }
  const dispatcherSecret = () => (secretFile ? readDispatcherSecret(secretFile) : null);
  if (config.approvalKeyFile !== undefined) log('config key approvalKeyFile is ignored: the approval key is compiled into the bridge');
  if (permissions.compiledPin() === null) log('no approval key compiled in (approval-pin.js): every permission answer is refused');
  const server = http.createServer(createHandler({ desktop, getConfig, log, fetchImpl, outbox, dispatcherSecret, paths }));
  server.on('error', (error) => log(`server error: ${error.message}`));
  if (typeof desktop.turnStates === 'function') {
    const watcher = createTurnWatcher({ desktop, getConfig, log, fetchImpl, outbox, paths, ...(stateDir ? { statusDir: path.join(stateDir, 'status') } : {}) });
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

module.exports = { startTap, createHandler, dispatcherSecretPath, createTurnWatcher, readStopStamps, reportFingerprint, SPOOLED_MAX_AGE_MS, ceoLineage, ceoDirectReports, ceoPeers, loadConfig, runGate, postSigned, tokenMatches, ALLOWED_TOOLS, REFUSED_TOOLS };
