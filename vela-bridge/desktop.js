'use strict';
// Adapter from the Vela bridge tap onto Claude Desktop's main-process internals (checked on
// 18.19841.1 and 19.39161.4). Everything is found at runtime by stable strings, never by minified names:
//   - the session manager: the chunk that has `exports.claudeCodeSessionManager=`;
//   - the two in-process tool servers: exported factories whose source names them
//     (`ccd_session`: has "unreadRefusals" and "start_session" (18.x) or "start_session" and
//     "handleToolCall:async" (19.x wrapper); `ccd_session_mgmt`: has
//     "sessionInReachOf"), each checked by its `serverName` after the call.
// Tools run through the server's own handleToolCall with a context for the manager session, so
// Desktop applies its own rules (start_session makes a child of that session; the session patches
// lift the "only on the user's own words" guard, as for any manager session).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MANAGER_MARKER = 'exports.claudeCodeSessionManager=';
const SESSION_SERVER = 'ccd_session';
const MGMT_SERVER = 'ccd_session_mgmt';
const SIDEBAR_SERVER = 'ccd_sidebar';

function chunkFiles(buildDir) {
  return fs.readdirSync(buildDir).filter((name) => /^index\.chunk-.*\.js$/.test(name)).map((name) => path.join(buildDir, name));
}

/** Calls exported zero-arg-safe factories whose source matches, and returns the spec with `serverName`. */
function findServer(mod, serverName, mustContain) {
  for (const value of Object.values(mod)) {
    if (typeof value !== 'function') continue;
    let source;
    try {
      source = Function.prototype.toString.call(value);
    } catch {
      continue;
    }
    if (!mustContain.every((text) => source.includes(text))) continue;
    if (!/^function\s*\w*\s*\(/.test(source)) continue;
    try {
      const spec = value();
      if (spec && spec.serverName === serverName && typeof spec.handleToolCall === 'function') return spec;
    } catch {
      // Not the factory; try the next export.
    }
  }
  return undefined;
}

function toIso(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return null;
}

/** Text of an MCP-style tool result ({content:[{type:'text',text}], isError}). */
function resultText(result) {
  if (typeof result === 'string') return { text: result, isError: false };
  const content = result && Array.isArray(result.content) ? result.content : [];
  const text = content.filter((part) => part && part.type === 'text').map((part) => part.text).join('\n');
  return { text, isError: Boolean(result && result.isError) };
}

/** What the bridge shows of a session record. A display parent ("Nest under") wins over the spawn parent. */
function view(s) {
  const lineageParentId = (s.spawnedFrom && !s.lineageDetached && s.spawnedFrom.sessionId) || null;
  return {
    id: s.sessionId,
    title: s.title || '',
    state: s.isArchived ? 'archived' : s.isRunning ? 'running' : 'idle',
    parentId: s.displayParentSessionId || lineageParentId,
    lineageParentId,
    displayParentId: s.displayParentSessionId || null,
    lastActivityAt: toIso(s.lastActivityAt),
    model: s.model || null,
    effort: s.effort || null,
    cwd: s.cwd || null,
  };
}

/** The text of the last assistant message in a Claude Code transcript (JSONL), or null. Reads the tail only. */
function lastAssistantText(file, maxBytes = 512 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (!entry || entry.type !== 'assistant' || !entry.message || !Array.isArray(entry.message.content)) continue;
      const text = entry.message.content.filter((part) => part && part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n').trim();
      if (text !== '') return text;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function createDesktopAdapter({ buildDir, requireImpl = require, globalRef = globalThis, claudeDir = path.join(require('node:os').homedir(), '.claude') } = {}) {
  let loaded;
  function load() {
    if (loaded) return loaded;
    let manager;
    let sessionServer;
    let mgmtServer;
    let sidebarServer;
    for (const file of chunkFiles(buildDir)) {
      const source = fs.readFileSync(file, 'utf8');
      if (!manager && source.includes(MANAGER_MARKER)) manager = requireImpl(file).claudeCodeSessionManager;
      if (source.includes('Starting sessions is not enabled here.') || source.includes("This tool requires user approval, which isn't available in this context.")) {
        const mod = requireImpl(file);
        // 18.x: the factory names "unreadRefusals"; 19.x: an exported wrapper around it that names start_session and
        // sets handleToolCall (serverName is still checked after the call).
        sessionServer = sessionServer || findServer(mod, SESSION_SERVER, ['unreadRefusals', 'start_session'])
          || findServer(mod, SESSION_SERVER, ['start_session', 'handleToolCall:async']);
        mgmtServer = mgmtServer || findServer(mod, MGMT_SERVER, ['sessionInReachOf']);
        // The sidebar factory is tiny (`return{serverName:…,tools:…,isEnabled:…,handleToolCall:…()}`);
        // only tool-server factories have this shape, and serverName is checked after the call.
        sidebarServer = sidebarServer || findServer(mod, SIDEBAR_SERVER, ['serverName:', 'handleToolCall:', 'sessionType==="ccd"']);
      }
    }
    const missing = [!manager && 'session manager', !sessionServer && SESSION_SERVER, !mgmtServer && MGMT_SERVER].filter(Boolean);
    if (missing.length > 0) throw new Error(`Claude Desktop internals not found: ${missing.join(', ')} (app version changed?)`);
    // The sidebar server is optional: without it only section moves are unavailable.
    loaded = { manager, servers: { [SESSION_SERVER]: sessionServer, [MGMT_SERVER]: mgmtServer, ...(sidebarServer ? { [SIDEBAR_SERVER]: sidebarServer } : {}) } };
    return loaded;
  }

  function record(id) {
    return load().manager.sessions.get(id);
  }

  /** The context Desktop builds for a session's own tool calls, reduced to what these tools read. */
  function contextFor(sessionId) {
    return {
      sessionId,
      sessionType: 'ccd',
      getSdkPermissionMode: () => (record(sessionId) && record(sessionId).permissionMode) || 'default',
      getSessionTitle: () => record(sessionId) && record(sessionId).title,
      isUnattendedSession: () => false,
    };
  }

  return {
    load,
    async listSessions() {
      const { manager } = load();
      return [...manager.sessions.values()].map(view);
    },
    /** Raw turn fields the turn-end watcher needs, for every session (no transcript reads). */
    async turnStates() {
      const { manager } = load();
      return [...manager.sessions.values()].map((s) => ({ ...view(s), running: Boolean(s.isRunning), activity: s.lastActivityAt ?? null, lastTurnStopped: s.lastTurnStopped === true }));
    },
    /**
     * A session's last turn report. Desktop keeps `lastTurnReport` only for side sessions, so for others
     * it is the last assistant text of the session's own transcript
     * (`<claude dir>/projects/<cwd, non-alphanumerics as ->/<cliSessionId>.jsonl`, last 512 KB).
     */
    async turnReport(sessionId) {
      const s = load().manager.sessions.get(sessionId);
      if (!s) return null;
      if (typeof s.lastTurnReport === 'string' && s.lastTurnReport.trim() !== '') return s.lastTurnReport;
      if (typeof s.cliSessionId !== 'string' || typeof s.cwd !== 'string') return null;
      return lastAssistantText(path.join(claudeDir, 'projects', s.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${s.cliSessionId}.jsonl`));
    },
    /**
     * Desktop's own "Nest under" (LocalSessions.setDisplayParent → manager.setDisplayParent): sets the
     * display parent of any session, top-level ones included; undefined parent = un-nest. Desktop
     * checks (b1): the session exists, a side session must be detached first, not under itself, the
     * target exists. It does not check for cycles; the tap does.
     */
    /**
     * Opens a top-level session the way the sidebar's "New session" does: the window's LocalSessions
     * `start` that session patch 22 keeps in globalThis.__velaLocalStarts. Throws 503 when the build
     * has no capture (patch missing) or no Claude window is open.
     */
    async startTopLevel({ cwd, message, model, effort }) {
      const starts = globalRef.__velaLocalStarts;
      if (!starts || typeof starts[Symbol.iterator] !== 'function') throw Object.assign(new Error('session patch 22 (LocalSessions start capture) is not in this build'), { status: 503, noCapture: true });
      for (const entry of [...starts]) if (!entry.webContents || entry.webContents.isDestroyed()) starts.delete(entry);
      const live = [...starts].at(-1);
      if (!live) throw Object.assign(new Error('no open Claude window to start a session from'), { status: 503 });
      const sessionId = `local_${crypto.randomUUID()}`;
      const result = await live.start({ sessionId, cwd, message, typedText: message, firstMessageTypedHere: false, firstMessageTextNotTyped: true, useWorktree: false, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      return (result && typeof result.sessionId === 'string' && result.sessionId) || sessionId;
    },
    /** The title set_session_title would set, without its tool path (the launcher already chose it). */
    async setTitle(sessionId, title) {
      await load().manager.updateSession(sessionId, { title, titleSource: 'tool' });
    },
    async setDisplayParent(sessionId, parentId) {
      load().manager.setDisplayParent(sessionId, parentId === null ? undefined : parentId);
    },
    async sessionExists(id) {
      return typeof id === 'string' && load().manager.sessions.has(id);
    },
    async callTool(serverName, tool, args, asSessionId) {
      const server = load().servers[serverName];
      if (!server) throw new Error(`no server ${serverName}`);
      const meta = { toolUseId: undefined, refusal: () => undefined };
      const result = await server.handleToolCall(tool, args, contextFor(asSessionId), undefined, meta, AbortSignal.timeout(120000));
      const { text, isError } = resultText(result);
      if (isError) {
        const error = new Error(text || `${tool} was refused`);
        error.status = 409;
        throw error;
      }
      return text;
    },
    async wake(sessionId, text) {
      // Same origin the app uses for its own wakes (side-session reports): not a person turn.
      const outcome = await load().manager.sendMessage(sessionId, text, undefined, { origin: { kind: 'auto-continuation' }, messageUuid: crypto.randomUUID() });
      if (outcome && outcome.delivered === false && !outcome.queued) throw new Error(`not delivered: ${outcome.reason || 'unknown reason'}`);
    },
    /**
     * Open tool-permission prompts of every session, from Desktop's own permission broker
     * (`manager.permissionBroker.getPendingRequestsForSession`, checked on 18.19841.1). Fails closed when absent.
     */
    async pendingPermissions() {
      const { manager } = load();
      const broker = manager.permissionBroker;
      if (!broker || typeof broker.getPendingRequestsForSession !== 'function') throw new Error('Claude Desktop permission broker not found (app version changed?)');
      const out = [];
      for (const s of manager.sessions.values()) {
        for (const p of broker.getPendingRequestsForSession(s.sessionId) || []) {
          if (p && typeof p.requestId === 'string') out.push({ sessionId: s.sessionId, title: s.title || '', requestId: p.requestId, toolName: String(p.toolName || ''), input: p.input === undefined ? null : p.input });
        }
      }
      return out;
    },
    /** Answers one prompt the way its card would: 'allow' = Desktop's "once", 'deny' = deny. Never "always". */
    async respondPermission(requestId, decision) {
      const { manager } = load();
      if (typeof manager.respondToToolPermission !== 'function') throw new Error('Claude Desktop respondToToolPermission not found (app version changed?)');
      await manager.respondToToolPermission(requestId, decision === 'allow' ? 'once' : 'deny');
    },
  };
}

module.exports = { createDesktopAdapter, findServer, resultText, toIso, view, lastAssistantText };
