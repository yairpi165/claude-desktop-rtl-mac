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
// The outbox file has two writers: the running bridge and `vela-bridge outbox retire`. Both write it under
// `<outbox>.lock` (O_EXCL lock file with the writer's pid; a dead pid or a 30 s old lock is stale), and the
// bridge re-reads the file under that lock before every save and every send: an item it had on disk that is
// gone from disk was retired, so it is dropped from memory and never sent or written back.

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
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

class OutboxLockError extends Error {}

function lockIsStale(lockFile) {
  try {
    const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
    if (Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS) return true;
    if (!Number.isInteger(pid) || pid <= 0) return false; // being written: give it the stale window
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return error.code === 'ESRCH';
    }
  } catch {
    return false; // gone already: the next try takes it
  }
}

/** Runs `fn` holding `lockFile` (synchronous; waits up to `waitMs`, then throws OutboxLockError). */
function withFileLock(lockFile, fn, waitMs = LOCK_WAIT_MS) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeSync(fd, String(process.pid));
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if (error.code === 'ENOENT') {
        fs.mkdirSync(path.dirname(lockFile), { recursive: true });
        continue;
      }
      if (error.code !== 'EEXIST') throw error;
      if (lockIsStale(lockFile)) {
        try {
          fs.unlinkSync(lockFile);
        } catch {
          // someone else cleared it
        }
        continue;
      }
      if (Date.now() >= deadline) throw new OutboxLockError('the outbox is locked by another writer');
      Atomics.wait(SLEEP, 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // already gone
    }
  }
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

/**
 * The outbox. `enqueue` stores a report (and returns at once); `flush` sends what is due. State lives in
 * `<stateDir>/vela-bridge-outbox.json`; dead letters in `<stateDir>/vela-bridge-dead-letter.jsonl`.
 * The outbox file also keeps `seen` (session id -> last turn activity handled) for the turn watcher, so a
 * turn that ended just before a restart is still reported after it, and `relayed` (session id -> fingerprint
 * of the last report relayed), so the same report is never relayed twice in a row, restarts included.
 */
function createInboundOutbox({ getCeo, stateDir = DEFAULT_STATE_DIR, fetchImpl = fetch, now = () => Date.now(), log = () => {} }) {
  const file = path.join(stateDir, 'vela-bridge-outbox.json');
  const deadFile = path.join(stateDir, 'vela-bridge-dead-letter.jsonl');
  const alertFile = path.join(stateDir, 'logs', 'vela-bridge-alerts.log');
  const statusFile = path.join(stateDir, 'status', 'vela-bridge-inbound.json');
  const lockFile = `${file}.lock`;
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
  let deadCount = 0;
  let running = null;
  let seenDirty = false;
  let locked = 0; // depth: this outbox holds the lock
  let onDisk = new Set(state.items.map((item) => item.key)); // keys of the last file read or written

  /** Runs `fn` under the outbox lock. The bridge (`strict` false) writes without it after 5 s rather than lose a report. */
  function locking(fn, strict = false) {
    if (locked > 0) return fn();
    const inner = () => {
      locked += 1;
      try {
        return fn();
      } finally {
        locked -= 1;
      }
    };
    try {
      return withFileLock(lockFile, inner);
    } catch (error) {
      if (!(error instanceof OutboxLockError) || strict) throw error;
      log('inbound: outbox lock not taken in 5 s; writing without it so no report is lost');
      return inner();
    }
  }
  /** Drops items another writer (outbox retire) took off the file since this outbox last read or wrote it. */
  function reconcile() {
    const disk = readOutboxFile(file);
    if (!disk) return; // missing or unreadable: no information, keep everything
    const current = new Set(disk.items.map((item) => item && item.key));
    const gone = [...onDisk].filter((key) => !current.has(key));
    if (gone.length > 0) {
      const goneSet = new Set(gone);
      state.items = state.items.filter((item) => !goneSet.has(item.key));
      log(`inbound: ${gone.length} report(s) were retired by another writer; dropped here`);
    }
    onDisk = current;
  }
  const writeState = () => {
    writePrivate(file, JSON.stringify(state, null, 2) + '\n');
    onDisk = new Set(state.items.map((item) => item.key));
  };
  const save = () =>
    locking(() => {
      reconcile();
      writeState();
    });
  function writeStatus() {
    try {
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
  function deadLetter(item, reason) {
    fs.mkdirSync(path.dirname(deadFile), { recursive: true });
    fs.appendFileSync(deadFile, JSON.stringify({ ...item, dead_at: new Date(now()).toISOString(), reason }) + '\n', { mode: 0o600 });
    fs.chmodSync(deadFile, 0o600);
    deadCount += 1;
    state.items = state.items.filter((other) => other.key !== item.key);
    raise(`report ${item.key} from "${item.source}" moved to ${deadFile}: ${reason}`);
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
    locking(reconcile);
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
      locking(reconcile);
      if (!state.items.includes(item)) continue; // retired while this flush ran
      let result;
      try {
        result = await sendOne(item, target, token);
      } catch (error) {
        result = { status: 0, code: error && error.name === 'TimeoutError' ? 'timeout' : 'network' };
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
   * to the dead-letter file through `deadLetter` (append first, then drop), under the outbox lock, from a fresh
   * read of the file. Sends nothing. `dryRun` reads only. On an append failure the items already appended are
   * saved as retired, the rest stay pending, and the error is thrown with `retired` / `pending` counts.
   * Returns { matched, retired, pending, bySource, keys } (no report text).
   */
  function retire({ queuedBefore, dryRun = false }) {
    if (!Number.isFinite(queuedBefore)) throw new Error('queuedBefore must be epoch ms');
    const pick = (items) => items.filter((item) => Number(item.queuedAt) < queuedBefore);
    const summary = (items, retired, pending) => {
      const bySource = {};
      for (const item of items) bySource[item.source] = (bySource[item.source] || 0) + 1;
      return { matched: items.length, retired, pending, bySource, keys: items.map((item) => keySuffix(item.key)) };
    };
    if (dryRun) {
      const disk = readOutboxFile(file) || { items: [] };
      const items = pick(disk.items);
      return summary(items, 0, disk.items.length);
    }
    return locking(() => {
      const disk = readOutboxFile(file);
      if (disk) {
        const map = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
        state = { version: 1, items: disk.items, seen: map(disk.seen), relayed: map(disk.relayed) };
        onDisk = new Set(state.items.map((item) => item.key));
      }
      const items = pick(state.items);
      let retired = 0;
      let failure = null;
      for (const item of items) {
        try {
          deadLetter(item, RETIRE_REASON);
          retired += 1;
        } catch (error) {
          failure = error;
          break;
        }
      }
      if (retired > 0) writeState();
      try {
        deadCount = fs.readFileSync(deadFile, 'utf8').split('\n').filter(Boolean).length;
      } catch {
        // no dead-letter file: deadCount stays as counted
      }
      if (retired > 0) raise(`${retired} report(s) queued before ${new Date(queuedBefore).toISOString()} retired to the dead-letter file (${RETIRE_REASON})`);
      writeStatus();
      const result = summary(items, retired, state.items.length);
      if (failure) {
        const error = new Error(`dead-letter append failed (${failure.code || 'error'}); ${retired} retired, ${state.items.length} still pending`);
        Object.assign(error, result);
        throw error;
      }
      return result;
    }, true);
  }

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
      if (!seenDirty) return;
      seenDirty = false;
      save();
    },
    files: { file, deadFile, alertFile, statusFile },
  };
}

module.exports = { createInboundOutbox, inboundTarget, inboundConfigured, sanitizeSource, truncateUtf8, readToken, InboundConfigError, GIVE_UP_MS, HELD_RETRY_MS, parseCutoff, readOutboxFile, withFileLock, OutboxLockError, RETIRE_REASON };
