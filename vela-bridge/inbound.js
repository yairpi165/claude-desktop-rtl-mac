'use strict';
// VELA-640 client: delivers reports to the CEO's Vela conversation through the Vela Bridge route
// `POST /agent-tools/v1/inbound` (an internal, hidden Hermes turn; no LLM reads the text on the way).
//
// Config, in vela-bridge.json:  "ceo": { "inbound": { "url", "tokenFile", "conversationId" } }
//   url            the Vela Bridge route on a loopback address (http, 127.0.0.1 / localhost / [::1]); any
//                  other host is refused, so the agent token never leaves the machine
//   tokenFile      the agent's EXISTING token file (mode 0600, re-read on every call; never rotated here).
//                  The token itself is never written to vela-bridge.json, a log line or a report.
//   conversationId the CEO's Vela conversation (uuid)
//
// Nothing is lost silently. Every report sits in a 0600 outbox file until the route answers 200, so a
// Desktop restart resumes it with the SAME idempotency key (the route never runs a key twice).
//   200            done
//   202/429/5xx/network   retried, same key, backoff 5 s .. 5 min
//   401/403/404, refused config, redirect   kept and retried every 5 min, with an alert (health check)
//   400/409/413/422 (cannot succeed)        moved to the 0600 dead-letter file at once, with an alert
//   24 h without a 200                      moved to the dead-letter file, with an alert
// Alerts: one line per new problem in <state>/logs/vela-bridge-alerts.log and the current state in
// <state>/status/vela-bridge-inbound.json (no desktop_session key, so the watchdog skips it).
//
// The outbox file has two writers: the running bridge and `vela-bridge outbox retire`. Both write it only under
// `<outbox>.lock` ("<pid> <nonce>", created O_EXCL; stale only when the pid is dead). The bridge tries the lock
// once and, when another writer holds it, keeps its change in memory and saves on its next tick: it never writes
// unlocked and never blocks. Retire records each item it takes in the dead-letter file (reason RETIRE_REASON)
// before the item leaves the outbox file; the bridge reads new dead-letter lines (append-only, from a saved
// offset) before every save and every send and drops the items they name (same key and queuedAt). An item is
// dropped only on such a record, never because it is missing from the file.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_STATE_DIR = process.env.VELA_STATE_DIR && path.isAbsolute(process.env.VELA_STATE_DIR) ? process.env.VELA_STATE_DIR : path.join(os.homedir(), '.vela');
const MIN_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const HELD_RETRY_MS = 5 * 60 * 1000;
const GIVE_UP_MS = 24 * 60 * 60 * 1000;
const TEXT_MAX_BYTES = 16 * 1024; // the route takes <= 16 KiB UTF-8
const RATE_PAUSE_MS = 60 * 1000; // 429: the route allows 30 requests per agent per minute
const SOURCE_MAX = 100;
const KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DEAD = new Set([400, 409, 413, 422]);
const HELD = new Set([401, 403, 404]);
const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 30 * 1000;
const RETIRE_REASON = 'stale: retired by CEO before repair';
const LOCK_ALERT_MS = 5 * 60 * 1000; // deferred this long in a row: alert (a lock that never turns stale)
const LOCK_ALERT = 'reports held: the outbox lock (vela-bridge-outbox.json.lock) has been held by another writer for 5 min or more; nothing is sent or saved until it is released (check for a stuck outbox retire or a non-file at that path)';
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

class OutboxLockError extends Error {}

/**
 * A lock file left by a dead writer. The file holds "<pid> <nonce>". Stale only when that pid is gone (ESRCH),
 * or when it holds no pid and is older than 30 s (a writer that died between create and write). A live pid is
 * never stale however old the lock; a lock that cannot be read or stat'ed is never stale.
 */
function lockIsStale(lockFile) {
  let stat;
  let content;
  try {
    stat = fs.lstatSync(lockFile);
    content = fs.readFileSync(lockFile, 'utf8');
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const pid = Number(content.trim().split(/\s+/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return Date.now() - stat.mtimeMs > LOCK_STALE_MS;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

/**
 * Clears a stale lock without racing another waiter: move it aside, and if what was moved is not the stale lock
 * we judged (another waiter already replaced it with a live one), put it back.
 */
function takeOverStale(lockFile) {
  let judged;
  try {
    judged = fs.readFileSync(lockFile, 'utf8');
  } catch {
    return;
  }
  const aside = `${lockFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.stale`;
  try {
    fs.renameSync(lockFile, aside);
  } catch {
    return; // gone already
  }
  let moved = null;
  try {
    moved = fs.readFileSync(aside, 'utf8');
  } catch {
    // unreadable: treat as the one judged
  }
  if (moved !== null && moved !== judged) {
    try {
      fs.linkSync(aside, lockFile); // atomic: fails if a new lock exists already
    } catch {
      // a new lock was taken meanwhile; nothing to restore
    }
  }
  try {
    fs.unlinkSync(aside);
  } catch {
    // already gone
  }
}

const SLEEP = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
function sleepSync(ms) {
  if (SLEEP) Atomics.wait(SLEEP, 0, 0, ms);
  else {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // no Atomics here: spin (retire only, never the bridge)
    }
  }
}

/**
 * Runs `fn` holding `lockFile`. `waitMs` 0 tries once (the bridge: never blocks Desktop's main thread); more
 * waits synchronously (retire, a CLI process). Throws OutboxLockError when the lock stays held; other errors
 * (EACCES …) are thrown with their code. Releases only a lock that still holds this writer's pid and nonce.
 */
function withFileLock(lockFile, fn, waitMs = LOCK_WAIT_MS) {
  const mine = `${process.pid} ${crypto.randomBytes(8).toString('hex')}\n`;
  const deadline = Date.now() + waitMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeSync(fd, mine);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if (error.code === 'ENOENT' && attempt === 0) {
        fs.mkdirSync(path.dirname(lockFile), { recursive: true });
        continue;
      }
      if (error.code !== 'EEXIST') throw error;
      if (lockIsStale(lockFile) && attempt < 3) {
        takeOverStale(lockFile);
        continue;
      }
      if (Date.now() >= deadline) throw new OutboxLockError('the outbox is locked by another writer');
      sleepSync(20);
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (fs.readFileSync(lockFile, 'utf8') === mine) fs.unlinkSync(lockFile);
    } catch {
      // already gone
    }
  }
}

/** True when another live writer holds the lock now (a stale lock does not count). */
function lockHeldByOther(lockFile) {
  return fs.existsSync(lockFile) && !lockIsStale(lockFile);
}

/** Parses the outbox file; null when it is missing or not an outbox (never throws). */
function readOutboxFile(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && Array.isArray(raw.items) ? raw : null;
  } catch {
    return null;
  }
}

/** ISO-8601 with a date, a time and a zone (Z or +hh:mm) -> epoch ms; throws on anything else. */
function parseCutoff(value) {
  const ms = Date.parse(String(value));
  if (!ISO_RE.test(String(value)) || Number.isNaN(ms)) throw new Error('--queued-before must be ISO-8601 with a time and a zone, e.g. 2026-12-16T09:00:00Z');
  return ms;
}

/** Last 8 characters of a key: enough to tell items apart, never the report itself. */
const keySuffix = (key) => String(key).slice(-8);

class InboundConfigError extends Error {}

/** `ceo.inbound` from the config, checked; throws InboundConfigError (message safe to log). */
function inboundTarget(ceo) {
  const inbound = ceo && ceo.inbound;
  if (!inbound || typeof inbound !== 'object') throw new InboundConfigError('ceo.inbound is not set');
  if ('token' in inbound) throw new InboundConfigError('ceo.inbound.token is refused: put the token in tokenFile (0600), never in vela-bridge.json');
  let url;
  try {
    url = new URL(String(inbound.url));
  } catch {
    throw new InboundConfigError('ceo.inbound.url is not a URL');
  }
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname) || url.username !== '' || url.password !== '') {
    throw new InboundConfigError('ceo.inbound.url must be http on a loopback address (127.0.0.1, localhost, [::1])');
  }
  if (typeof inbound.tokenFile !== 'string' || !path.isAbsolute(inbound.tokenFile)) throw new InboundConfigError('ceo.inbound.tokenFile must be an absolute path');
  if (typeof inbound.conversationId !== 'string' || !UUID_RE.test(inbound.conversationId)) throw new InboundConfigError('ceo.inbound.conversationId must be a uuid');
  return { url: url.href, tokenFile: inbound.tokenFile, conversationId: inbound.conversationId };
}

/** True when `ceo.inbound` is present (valid or not): the inbound path owns delivery then. */
function inboundConfigured(ceo) {
  return Boolean(ceo && ceo.inbound && typeof ceo.inbound === 'object');
}

function readToken(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new InboundConfigError(`token file ${file} is missing`);
  }
  if ((stat.mode & 0o077) !== 0) throw new InboundConfigError(`token file ${file} must be mode 0600 (it is ${(stat.mode & 0o777).toString(8)})`);
  const token = fs.readFileSync(file, 'utf8').trim();
  if (token === '') throw new InboundConfigError(`token file ${file} is empty`);
  return token;
}

/** Single line, no brackets, at most 100 characters (the route and the plugin check the same). */
function sanitizeSource(source) {
  const line = String(source || 'unknown').replace(/[\r\n\t]+/g, ' ').replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim();
  return (line === '' ? 'unknown' : line).slice(0, SOURCE_MAX);
}

/** Cuts `text` to at most `max` UTF-8 bytes without splitting a character. */
function truncateUtf8(text, max = TEXT_MAX_BYTES) {
  const value = String(text);
  if (Buffer.byteLength(value, 'utf8') <= max) return value;
  let bytes = 0;
  let out = '';
  for (const char of value) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > max) break;
    bytes += size;
    out += char;
  }
  return out;
}

/** Splits `text` into parts of at most `max` UTF-8 bytes, never inside a character; byte for byte when joined. */
function splitUtf8(text, max = TEXT_MAX_BYTES) {
  const parts = [];
  let rest = String(text);
  while (Buffer.byteLength(rest, 'utf8') > max) {
    const head = truncateUtf8(rest, max);
    parts.push(head);
    rest = rest.slice(head.length);
  }
  parts.push(rest);
  return parts;
}

function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

/** The outbox's files in a state dir (one definition for the bridge and the CLI). */
function outboxFiles(stateDir = DEFAULT_STATE_DIR) {
  const file = path.join(stateDir, 'vela-bridge-outbox.json');
  return {
    file,
    lockFile: `${file}.lock`,
    deadFile: path.join(stateDir, 'vela-bridge-dead-letter.jsonl'),
    alertFile: path.join(stateDir, 'logs', 'vela-bridge-alerts.log'),
    statusFile: path.join(stateDir, 'status', 'vela-bridge-inbound.json'),
  };
}

/**
 * The outbox. `enqueue` stores a report (and returns at once); `flush` sends what is due. State lives in
 * `<stateDir>/vela-bridge-outbox.json`; dead letters in `<stateDir>/vela-bridge-dead-letter.jsonl`.
 * The outbox file also keeps `seen` (session id -> last turn activity handled) for the turn watcher, so a
 * turn that ended just before a restart is still reported after it, and `relayed` (session id -> fingerprint
 * of the last report relayed), so the same report is never relayed twice in a row, restarts included.
 */
function createInboundOutbox({ getCeo, stateDir = DEFAULT_STATE_DIR, fetchImpl = fetch, now = () => Date.now(), log = () => {} }) {
  const { file, deadFile, alertFile, statusFile, lockFile } = outboxFiles(stateDir);
  let state = { version: 1, items: [], seen: {}, relayed: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const map = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
    if (raw && Array.isArray(raw.items)) state = { version: 1, items: raw.items, seen: map(raw.seen), relayed: map(raw.relayed) };
  } catch (error) {
    if (error.code !== 'ENOENT') log(`inbound: outbox ${file} unreadable (${error.message}); starting empty, file kept as .bad`);
    if (error.code !== 'ENOENT') {
      try {
        fs.renameSync(file, `${file}.bad`);
      } catch {
        // nothing to keep
      }
    }
  }
  let alert = null; // current problem line, or null
  let deadCount = 0; // lines in the dead-letter file, counted by readRetired
  let running = null;
  let seenDirty = false;
  let dirty = false; // a save was deferred (lock held by another writer)
  let deferredSince = null; // first flush deferred in the current run of deferrals
  let locked = 0; // depth: this outbox holds the lock
  let deadOffset = 0; // bytes of the dead-letter file already read
  let deadIno = null;

  /** `fn` under the outbox lock; LOCK_BUSY when another writer holds it and `waitMs` is 0. */
  const LOCK_BUSY = Symbol('busy');
  function locking(fn, waitMs = 0) {
    if (locked > 0) return fn();
    try {
      return withFileLock(
        lockFile,
        () => {
          locked += 1;
          try {
            return fn();
          } finally {
            locked -= 1;
          }
        },
        waitMs,
      );
    } catch (error) {
      if (error instanceof OutboxLockError && waitMs === 0) return LOCK_BUSY;
      throw error;
    }
  }
  const itemId = (item) => `${item.key}\n${item.queuedAt}`;
  /**
   * Reads dead-letter lines appended since the last call (complete lines only; append-only file, so no lock),
   * counts them, and drops in-memory items that a retire record names. Cheap when the file has not grown.
   */
  function readRetired() {
    let stat;
    try {
      stat = fs.statSync(deadFile);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    if (stat.ino !== deadIno || stat.size < deadOffset) {
      deadIno = stat.ino;
      deadOffset = 0;
      deadCount = 0;
    }
    if (stat.size === deadOffset) return;
    const buffer = Buffer.alloc(stat.size - deadOffset);
    const fd = fs.openSync(deadFile, 'r');
    try {
      fs.readSync(fd, buffer, 0, buffer.length, deadOffset);
    } finally {
      fs.closeSync(fd);
    }
    const end = buffer.lastIndexOf(0x0a);
    if (end < 0) return;
    deadOffset += end + 1;
    const retired = new Set();
    for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
      if (line === '') continue;
      deadCount += 1;
      try {
        const record = JSON.parse(line);
        if (record && record.reason === RETIRE_REASON) retired.add(itemId(record));
      } catch {
        // not a record of ours
      }
    }
    if (retired.size === 0) return;
    const before = state.items.length;
    state.items = state.items.filter((item) => !retired.has(itemId(item)));
    if (state.items.length < before) log(`inbound: ${before - state.items.length} report(s) retired by outbox retire; dropped here`);
  }
  /** Every retire record in the whole dead-letter file (retire only: a CLI run reads it once). */
  function retiredIdsInFile() {
    const ids = new Set();
    let text = '';
    try {
      text = fs.readFileSync(deadFile, 'utf8');
    } catch {
      return ids;
    }
    for (const line of text.split('\n')) {
      if (line === '') continue;
      try {
        const record = JSON.parse(line);
        if (record && record.reason === RETIRE_REASON) ids.add(itemId(record));
      } catch {
        // not a record of ours
      }
    }
    return ids;
  }
  const writeState = () => writePrivate(file, JSON.stringify(state, null, 2) + '\n');
  /** Bridge save: under the lock, after reading retire records; deferred (dirty) when the lock is busy. */
  function save() {
    const done = locking(() => {
      readRetired();
      writeState();
      dirty = false;
    });
    if (done === LOCK_BUSY) {
      dirty = true;
      log('inbound: outbox locked by another writer; save deferred to the next tick');
    }
  }
  function writeStatus() {
    try {
      readRetired();
      fs.mkdirSync(path.dirname(statusFile), { recursive: true });
      fs.writeFileSync(statusFile, JSON.stringify({ component: 'vela-bridge-inbound', state: alert ? 'alert' : 'ok', line: alert || '', pending: state.items.length, dead_letters: deadCount, at: new Date(now()).toISOString() }, null, 2) + '\n');
    } catch (error) {
      log(`inbound: status file not written (${error.message})`);
    }
  }
  function raise(line) {
    if (alert === line) return;
    alert = line;
    log(`inbound ALERT: ${line}`);
    try {
      fs.mkdirSync(path.dirname(alertFile), { recursive: true });
      fs.appendFileSync(alertFile, `${new Date(now()).toISOString()} ${line}\n`, { mode: 0o600 });
    } catch (error) {
      log(`inbound: alert log not written (${error.message})`);
    }
  }
  function deadLetter(item, reason, quiet = false) {
    fs.mkdirSync(path.dirname(deadFile), { recursive: true });
    fs.appendFileSync(deadFile, JSON.stringify({ ...item, dead_at: new Date(now()).toISOString(), reason }) + '\n', { mode: 0o600 });
    fs.chmodSync(deadFile, 0o600);
    state.items = state.items.filter((other) => other.key !== item.key);
    if (!quiet) raise(`report ${item.key} from "${item.source}" moved to ${deadFile}: ${reason}`);
  }

  /** Stores one report. Same key twice = one report. Returns false when it was already queued. */
  function enqueue({ key, source, text }) {
    if (!KEY_RE.test(String(key)) || String(key).length > 120) throw new Error('idempotency key must be 1-120 of [A-Za-z0-9._:-]');
    if (state.items.some((item) => item.key === key || item.key.startsWith(`${key}:`))) return false;
    // A report over the route's limit goes as parts `<key>:1..n` (the route's key charset has no '#').
    const parts = splitUtf8(String(text));
    const at = now();
    parts.forEach((part, i) => {
      state.items.push({ key: parts.length === 1 ? key : `${key}:${i + 1}`, source: sanitizeSource(source), text: part, queuedAt: at, tries: 0, nextAt: at });
    });
    save();
    writeStatus();
    return true;
  }

  async function sendOne(item, target, token) {
    const response = await fetchImpl(target.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ conversation_id: target.conversationId, text: item.text, source: item.source, idempotency_key: item.key }),
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });
    let code = '';
    try {
      const body = await response.json();
      code = String(body.error || body.status || '');
    } catch {
      // no JSON body
    }
    return { status: response.status, code };
  }

  async function flushOnce() {
    readRetired();
    // Another writer (outbox retire) holds the outbox: send and save nothing this tick.
    if (lockHeldByOther(lockFile)) {
      if (deferredSince === null) deferredSince = now();
      if (now() - deferredSince >= LOCK_ALERT_MS && alert !== LOCK_ALERT) {
        raise(LOCK_ALERT);
        writeStatus();
      }
      return { sent: 0, deferred: true };
    }
    deferredSince = null;
    if (alert === LOCK_ALERT) {
      alert = null;
      log('inbound: the outbox lock is free again; alert cleared');
      writeStatus();
    }
    if (dirty) save();
    const due = state.items.filter((item) => item.nextAt <= now());
    if (due.length === 0) return { sent: 0 };
    let target;
    let token;
    try {
      target = inboundTarget(getCeo());
      token = readToken(target.tokenFile);
    } catch (error) {
      if (!(error instanceof InboundConfigError)) throw error;
      for (const item of due) {
        if (now() - item.queuedAt >= GIVE_UP_MS) deadLetter(item, `no 200 in 24 h (last: ${error.message})`);
        else Object.assign(item, { nextAt: now() + HELD_RETRY_MS, lastError: error.message });
      }
      raise(`reports held: ${error.message}`);
      save();
      writeStatus();
      return { sent: 0 };
    }
    let sent = 0;
    let problem = null;
    for (const item of due) {
      readRetired();
      if (lockHeldByOther(lockFile)) break; // retire started: the rest waits for the next tick
      if (!state.items.includes(item)) continue; // retired while this flush ran
      let result;
      try {
        result = await sendOne(item, target, token);
      } catch (error) {
        result = { status: 0, code: error && error.name === 'TimeoutError' ? 'timeout' : 'network' };
      }
      readRetired();
      if (!state.items.includes(item)) {
        // Retired while it was in flight: never dead-letter it twice. A 200 means it also reached the CEO.
        if (result.status === 200) {
          sent += 1;
          log(`inbound: report ${item.key} was admitted while outbox retire took it (in flight); it is also in the dead letters`);
        }
        continue;
      }
      item.tries += 1;
      item.lastError = `${result.status} ${result.code}`.trim();
      if (result.status === 200) {
        state.items = state.items.filter((other) => other.key !== item.key);
        sent += 1;
        log(`inbound: report ${item.key} from "${item.source}" admitted${result.code === 'admitted' ? '' : ` (${result.code})`}`);
        continue;
      }
      if (DEAD.has(result.status)) {
        deadLetter(item, result.status === 409 ? `route answered ${item.lastError}: same key, other body (a bridge bug)` : `route answered ${item.lastError}`);
        continue;
      }
      if (result.status === 429) {
        // Per-agent limit: pause this report and every other due one for a minute.
        const until = now() + Math.max(RATE_PAUSE_MS, Math.min(MIN_BACKOFF_MS * 2 ** (item.tries - 1), MAX_BACKOFF_MS));
        for (const other of due) if (state.items.includes(other) && other.nextAt <= now()) other.nextAt = until;
        log(`inbound: rate limited by the route; reports paused for ${Math.round((until - now()) / 1000)} s`);
        break;
      }
      if (now() - item.queuedAt >= GIVE_UP_MS) {
        deadLetter(item, `no 200 in 24 h (last: ${item.lastError})`);
        continue;
      }
      if (HELD.has(result.status) || (result.status >= 300 && result.status < 400)) {
        item.nextAt = now() + HELD_RETRY_MS;
        problem = `reports held: the route answered ${item.lastError} (check ceo.inbound tokenFile / conversationId / url)`;
      } else {
        item.nextAt = now() + Math.min(MIN_BACKOFF_MS * 2 ** (item.tries - 1), MAX_BACKOFF_MS);
        log(`inbound: report ${item.key} not admitted yet (${item.lastError || 'no answer'}); retry ${item.tries + 1} later`);
      }
    }
    if (problem) raise(problem);
    else if (sent > 0 && alert && alert.startsWith('reports held')) alert = null;
    save();
    writeStatus();
    return { sent };
  }

  /** Sends what is due; concurrent calls share one run. */
  function flush() {
    if (!running) running = flushOnce().finally(() => (running = null));
    return running;
  }

  /**
   * `vela-bridge outbox retire`: every pending item queued before `queuedBefore` (epoch ms; equal is kept) goes
   * to the dead-letter file through `deadLetter` (append first, then drop; the appended line is the retire record
   * the bridge drops the item on), under the outbox lock (waits up to `lockWaitMs`), from a fresh read of the
   * file. Sends nothing. `dryRun` reads only. Errors carry a code and counts, never a path: an append failure
   * leaves that item and the rest pending; a write failure after appends leaves the file as it was, but the
   * appended items are retired all the same (the bridge drops them on their records).
   * Returns { matched, retired, pending, bySource, keys } (no report text).
   */
  function retire({ queuedBefore, dryRun = false, lockWaitMs = LOCK_WAIT_MS, afterRead = () => {} }) {
    if (!Number.isFinite(queuedBefore)) throw new Error('queuedBefore must be epoch ms');
    const pick = (items) => items.filter((item) => Number(item.queuedAt) < queuedBefore);
    const summary = (items, retired, pending) => {
      const bySource = {};
      for (const item of items) bySource[item.source] = (bySource[item.source] || 0) + 1;
      return { matched: items.length, retired, pending, bySource, keys: items.map((item) => keySuffix(item.key)) };
    };
    const fail = (message, result) => Object.assign(new Error(message), result || {});
    if (dryRun) {
      const disk = readOutboxFile(file);
      if (!disk) throw fail('the outbox file is missing or not a valid outbox; nothing changed');
      return summary(pick(disk.items), 0, disk.items.length);
    }
    let out;
    try {
      out = locking(() => {
        const disk = readOutboxFile(file);
        if (!disk) throw fail('the outbox file is missing or not a valid outbox; nothing changed');
        const map = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
        // Items an earlier run already dead-lettered (its outbox write failed) are retired already: never append twice.
        const done = retiredIdsInFile();
        state = { version: 1, items: disk.items.filter((item) => !done.has(itemId(item))), seen: map(disk.seen), relayed: map(disk.relayed) };
        const stale = disk.items.length - state.items.length; // in the file, but retired already
        afterRead();
        const items = pick(state.items);
        let retired = 0;
        let failure = null;
        for (const item of items) {
          try {
            deadLetter(item, RETIRE_REASON, true);
            retired += 1;
          } catch (error) {
            failure = fail(`dead-letter append failed (${error.code || 'error'})`);
            break;
          }
        }
        if (retired > 0 || stale > 0) {
          try {
            writeState();
          } catch (error) {
            failure = fail(`outbox write failed (${error.code || 'error'}); the ${retired} appended report(s) are retired all the same (the bridge drops them on their dead-letter records)`);
          }
          if (retired > 0) raise(`${retired} report(s) queued before ${new Date(queuedBefore).toISOString()} retired to the dead-letter file (${RETIRE_REASON})`);
        }
        writeStatus();
        const result = summary(items, retired, state.items.length);
        if (failure) throw Object.assign(failure, result, { message: `${failure.message}; ${retired} retired, ${state.items.length} still pending` });
        return result;
      }, lockWaitMs);
    } catch (error) {
      if (error instanceof OutboxLockError || error.bySource || /nothing changed/.test(error.message)) throw error;
      throw fail(`outbox lock failed (${error.code || 'error'}); nothing changed`);
    }
    return out;
  }

  readRetired(); // items retired while the bridge was down never come back

  return {
    enqueue,
    flush,
    retire,
    pending: () => state.items.map((item) => ({ ...item })),
    seen: () => state.seen,
    /** Records a handled turn activity; `saveSeen` writes the changes (once per watcher tick). */
    setSeen(id, activity) {
      if (state.seen[id] === activity) return;
      state.seen[id] = activity;
      seenDirty = true;
    },
    relayed: () => state.relayed,
    /** Records the fingerprint of the report last relayed for a session; written by `saveSeen`. */
    setRelayed(id, fingerprint) {
      if (state.relayed[id] === fingerprint) return;
      state.relayed[id] = fingerprint;
      seenDirty = true;
    },
    saveSeen() {
      if (!seenDirty && !dirty) return;
      seenDirty = false;
      save();
    },
    files: { file, deadFile, alertFile, statusFile, lockFile },
  };
}

module.exports = { outboxFiles, DEFAULT_STATE_DIR, lockIsStale, createInboundOutbox, inboundTarget, inboundConfigured, sanitizeSource, truncateUtf8, readToken, InboundConfigError, GIVE_UP_MS, HELD_RETRY_MS, parseCutoff, readOutboxFile, withFileLock, OutboxLockError, RETIRE_REASON };
