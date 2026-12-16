#!/usr/bin/env node
'use strict';
// vela-bridge CLI: talks to the tap in the running patched Claude Desktop.
//   vela-bridge sessions
//   vela-bridge start --as <manager id> --title "Vela OSS <role> <n>" --prompt "<brief>" --cwd DIR --model ID --effort LEVEL
//   vela-bridge start --section <section id> --title … --prompt … [--via <starter id>] --cwd DIR --model ID --effort LEVEL
//                     (no --as: a top-level session for the CEO, filed into the section)
//                     --cwd, --model and --effort are required: no Desktop default (home folder, default model) is used
//   vela-bridge sessions   (state, id, title, model, effort, folder, parent)
//   vela-bridge reparent --session <id> --to <new parent id>   (or --top to un-nest)
//   vela-bridge section  --session <id>[,<id>…] --section <section id>
//   vela-bridge tool  --as <session id> --tool <name> --args '<json>'
//   vela-bridge wake  --session <id> --text "<message>"
//   vela-bridge ceo   --from "<session title>" --text "<message>"      (message to the CEO in Vela)
//   vela-bridge outbox retire --queued-before <ISO-8601> [--dry-run]
//                     moves every pending CEO report queued before the cutoff (equal is kept) to the dead-letter
//                     file; sends nothing. Works on the state dir directly ($VELA_STATE_DIR or ~/.vela) under the
//                     outbox lock, so it is safe while a bridge that honours the lock runs. Prints counts, sources
//                     and key suffixes only (never report text, tokens or paths).
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { configPath } = require('./paths.js');

async function call(method, route, body) {
  const config = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  const response = await fetch(`http://127.0.0.1:${config.port}${route}`, {
    method,
    headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

function outbox(positionals, values) {
  const { createInboundOutbox, parseCutoff, readOutboxFile, outboxFiles, DEFAULT_STATE_DIR } = require('./inbound.js');
  if (positionals.length !== 1 || positionals[0] !== 'retire') throw new Error('usage: vela-bridge outbox retire --queued-before <ISO-8601> [--dry-run]');
  if (!values['queued-before']) throw new Error('outbox retire needs --queued-before <ISO-8601>');
  const cutoff = parseCutoff(values['queued-before']);
  const stateDir = DEFAULT_STATE_DIR;
  // The state dir by its last name only (never a full path): enough to see $VELA_STATE_DIR took effect.
  console.log(`state dir: ${path.basename(stateDir)}${process.env.VELA_STATE_DIR ? ' (from VELA_STATE_DIR)' : ''}`);
  const outboxFile = outboxFiles(stateDir).file; // the same file the box below uses
  if (!fs.existsSync(outboxFile)) {
    console.log('no outbox file: nothing pending, nothing retired');
    return 0;
  }
  if (!readOutboxFile(outboxFile)) throw new Error('the outbox file is not a valid outbox; nothing changed');
  const refuse = () => {
    throw new Error('outbox retire never sends');
  };
  const box = createInboundOutbox({ getCeo: () => ({}), stateDir, fetchImpl: refuse });
  const dryRun = Boolean(values['dry-run']);
  const print = (result) => {
    const at = new Date(cutoff).toISOString();
    console.log(dryRun ? `dry run: ${result.matched} report(s) queued before ${at} would be retired; ${result.pending} pending in all; nothing written` : `retired ${result.retired} of ${result.matched} report(s) queued before ${at} to the dead-letter file; ${result.pending} still pending`);
    for (const [source, count] of Object.entries(result.bySource).sort()) console.log(`  ${count}  ${source}`);
    if (result.keys.length > 0) console.log(`  keys (last 8 chars): ${result.keys.join(' ')}`);
    if (result.matched > 0) console.log('  note: a report the running bridge had already in flight when retire ran may still reach the CEO; it is in the dead letters all the same');
  };
  try {
    print(box.retire({ queuedBefore: cutoff, dryRun }));
    return 0;
  } catch (error) {
    if (error.bySource) print(error);
    // Belt and braces: no absolute path ever leaves this command.
    throw new Error(`outbox retire stopped: ${error.message.split(stateDir).join('<state dir>').replace(/\/[^\s'"()]+/g, '<path>')}`);
  }
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { values, positionals = [] } = parseArgs({
    args: rest,
    options: {
      as: { type: 'string' }, tool: { type: 'string' }, args: { type: 'string' }, session: { type: 'string' }, text: { type: 'string' },
      from: { type: 'string' }, title: { type: 'string' }, prompt: { type: 'string' }, cwd: { type: 'string' }, model: { type: 'string' },
      effort: { type: 'string' }, background: { type: 'string' }, section: { type: 'string' }, via: { type: 'string' }, to: { type: 'string' },
      top: { type: 'boolean' }, 'queued-before': { type: 'string' }, 'dry-run': { type: 'boolean' },
    },
    allowPositionals: command === 'outbox',
  });
  switch (command) {
    case 'sessions': {
      const { sessions } = await call('GET', '/v1/sessions');
      for (const s of sessions) {
        console.log(`${s.state.padEnd(8)} ${s.id}  ${s.title}  [${s.model || 'model ?'} ${s.effort || 'effort ?'} ${s.cwd || 'cwd ?'}]${s.parentId ? `  (parent ${s.parentId})` : ''}`);
      }
      return 0;
    }
    case 'start': {
      if (!values.title || !values.prompt) throw new Error('start needs --title and --prompt, and --as (a child) or --section (top-level)');
      const missing = ['cwd', 'model', 'effort'].filter((key) => !values[key]).map((key) => `--${key}`);
      if (missing.length > 0) throw new Error(`start needs --cwd, --model and --effort (missing: ${missing.join(', ')}): the folder and the role's model and effort from org/teamMap.md; there is no default`);
      if (!values.as) {
        const body = { title: values.title, prompt: values.prompt };
        for (const key of ['cwd', 'model', 'effort', 'background', 'via']) if (values[key]) body[key] = values[key];
        if (values.section) body.section_id = values.section;
        const result = await call('POST', '/v1/start', body);
        console.log(`Started top-level session ${result.session_id} ("${values.title}").`);
        for (const warning of result.warnings || []) console.log(`warning: ${warning}`);
        return 0;
      }
      const args = {
        initiation: 'user_asked', context: 'fresh', title: values.title, prompt: values.prompt,
        background: values.background || `Opened through the Vela bridge for its manager. ${values.title} works by its role charter and reports to its manager at the end of every turn.`,
      };
      for (const key of ['cwd', 'model', 'effort']) if (values[key]) args[key] = values[key];
      console.log((await call('POST', '/v1/tool', { as: values.as, tool: 'start_session', args })).text);
      return 0;
    }
    case 'reparent': {
      if (!values.session || (!values.to && !values.top)) throw new Error('reparent needs --session and --to <parent id> (or --top)');
      await call('POST', '/v1/reparent', { session_id: values.session, to_session_id: values.top ? null : values.to });
      console.log(values.top ? `${values.session} is top-level` : `${values.session} is now under ${values.to}`);
      return 0;
    }
    case 'section': {
      if (!values.session || !values.section) throw new Error('section needs --session and --section');
      console.log((await call('POST', '/v1/section', { session_ids: values.session.split(','), section_id: values.section })).text);
      return 0;
    }
    case 'tool': {
      if (!values.as || !values.tool) throw new Error('tool needs --as and --tool');
      console.log((await call('POST', '/v1/tool', { as: values.as, tool: values.tool, args: values.args ? JSON.parse(values.args) : {} })).text);
      return 0;
    }
    case 'wake': {
      if (!values.session || !values.text) throw new Error('wake needs --session and --text');
      await call('POST', '/v1/wake', { session_id: values.session, text: values.text });
      console.log('woken');
      return 0;
    }
    case 'ceo': {
      if (!values.text) throw new Error('ceo needs --text');
      await call('POST', '/v1/ceo', { from: values.from || process.env.CLAUDE_CODE_HOST_SESSION_ID || 'unknown', text: values.text });
      console.log('sent to the CEO');
      return 0;
    }
    case 'outbox':
      return outbox(positionals, values);
    default:
      console.error('usage: vela-bridge sessions | start (--as <id> | --section <id> [--via <id>]) --title --prompt --cwd --model --effort | reparent --session (--to <id> | --top) | section --session <ids> --section <id> | tool --as --tool [--args] | wake --session --text | ceo [--from] --text | outbox retire --queued-before <ISO-8601> [--dry-run]');
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (error) => {
    console.error(`vela-bridge: ${error.message}`);
    process.exitCode = 1;
  },
);
