#!/usr/bin/env node
'use strict';
// vela-bridge CLI: talks to the tap in the running patched Claude Desktop.
//   vela-bridge sessions
//   vela-bridge start --as <manager id> --title "Vela OSS <role> <n>" --prompt "<brief>" [--cwd DIR] [--model ID] [--effort LEVEL]
//   vela-bridge tool  --as <session id> --tool <name> --args '<json>'
//   vela-bridge wake  --session <id> --text "<message>"
//   vela-bridge ceo   --from "<session title>" --text "<message>"      (message to the CEO in Vela)
const fs = require('node:fs');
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

async function main(argv) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      as: { type: 'string' }, tool: { type: 'string' }, args: { type: 'string' }, session: { type: 'string' }, text: { type: 'string' },
      from: { type: 'string' }, title: { type: 'string' }, prompt: { type: 'string' }, cwd: { type: 'string' }, model: { type: 'string' },
      effort: { type: 'string' }, background: { type: 'string' },
    },
  });
  switch (command) {
    case 'sessions': {
      const { sessions } = await call('GET', '/v1/sessions');
      for (const s of sessions) console.log(`${s.state.padEnd(8)} ${s.id}  ${s.title}${s.parentId ? `  (parent ${s.parentId})` : ''}`);
      return 0;
    }
    case 'start': {
      if (!values.as || !values.title || !values.prompt) throw new Error('start needs --as, --title and --prompt');
      const args = {
        initiation: 'user_asked', context: 'fresh', title: values.title, prompt: values.prompt,
        background: values.background || `Opened through the Vela bridge for its manager. ${values.title} works by its role charter and reports to its manager at the end of every turn.`,
      };
      for (const key of ['cwd', 'model', 'effort']) if (values[key]) args[key] = values[key];
      console.log((await call('POST', '/v1/tool', { as: values.as, tool: 'start_session', args })).text);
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
    default:
      console.error('usage: vela-bridge sessions | start --as --title --prompt [--cwd --model --effort] | tool --as --tool [--args] | wake --session --text | ceo [--from] --text');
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
