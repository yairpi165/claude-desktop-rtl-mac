# Vela bridge

Lets the Vela CEO (a Hermes agent) and the Vela dispatcher drive Code-tab sessions in Claude-RTL, Yair's own window, with Desktop's own session tools. Added by `./patch.sh --install` after the session patches (`VELA_BRIDGE=0` skips it).

- **Tap** (`tap.js`, started by `boot.js` from one line appended to the chunk that exports `claudeCodeSessionManager`): HTTP on `127.0.0.1:47840`, `Authorization: Bearer <token>`. Port, token, launcher gate and CEO webhook live in `~/Library/Application Support/Claude/vela-bridge.json` (mode 0600, created on first start, re-read every few seconds).
- **Desktop adapter** (`desktop.js`): finds the session manager and the `ccd_session` / `ccd_session_mgmt` tool servers at runtime by stable strings and runs tools through their own `handleToolCall`, acting as a given session. `start_session` as manager M therefore creates a real child of M: nested under M in the sidebar, M woken when it ends a turn.

| Route | Does |
|---|---|
| `GET /v1/sessions` | every session: id, title, state (running / idle / archived), parent, last activity, model, effort, cwd |
| `POST /v1/tool {as, tool, args}` | one session tool as session `as`: `start_session`, `send_message`, `list_sessions`, `get_session`, `set_session_title`, `set_session_model`, `set_session_effort`, `archive_session`, `unarchive_session`, `stop_session`, `get_usage` (read-only plan limits, as the usage card shows them), `detach_session` (to the top level), `list_sections`, `move_sessions` (Desktop's own `ccd_sidebar` tools; need the app window). `delete_session` and `clear_session` are refused (they stay with Yair) |
| `POST /v1/wake {session_id, text}` | message into a session the way the app's own wakes are sent (not a person turn) |
| `POST /v1/ceo {from, text}` | Hermes Generic-V2 signed webhook to `ceo.url` (the CEO's Vela conversation) |
| `POST /v1/start {title, prompt, section_id?, via?, cwd?, model?, effort?}` | a top-level session for the CEO: `start_session` as `via` (else config `starter`, a session id; through the launcher gate), `detach_session` to the top level, `move_sessions` into `section_id` (a failed section move is a warning). CLI: `start --section <id> --title … --prompt … [--via <id>]` |
| `POST /v1/reparent {session_id, to_session_id\|null}` | Desktop's "Nest under" (`manager.setDisplayParent`; null un-nests). Desktop refuses a side session that is not detached, itself, or a missing target; the bridge also refuses loops. CLI: `reparent --session <id> (--to <id> \| --top)` |
| `POST /v1/section {session_ids, section_id}` | Desktop's "Move to section" (`ccd_sidebar` `move_sessions`). CLI: `section --session <id>[,<id>] --section <id>` |

Turn-end watcher (every 5 s): when a top-level session in the CEO's lineage goes from running to idle (lineage = open entries of the launcher registry `~/.vela/registry.json`, or `ceo.registryFile`, whose parent chain reaches `ceo.callerId`; CEO entries never; nothing is relayed without `ceo.callerId` or a readable registry; an optional `ceo.watchTitlePrefix` narrows it further), its `lastTurnReport` (≤1500 chars) goes to `ceo.url` as `vela_desktop_message` with `from` = title and a stable `x-request-id` per turn (3 tries). `ceo.watch: false` turns it off. A display parent ("Nest under") is shown as the session's parent in `/v1/sessions`. An un-nest (`/v1/reparent` to null) is reported to the launcher with `ceo.callerId` as caller, so the session stays the CEO's direct report.

`start_session` first runs the `gate` command (the Vela launcher: `["node", ".../vela-oss/tooling/runtime/launcher.ts", "hook"]`) with the same JSON a Claude Code PreToolUse hook gets plus `vela_caller_id`; a deny is returned as 403 and nothing starts. After a start the gate gets the PostToolUse JSON with the result.

```json
{
  "port": 47840,
  "token": "…generated…",
  "gate": ["/opt/homebrew/bin/node", "/Users/yairpinchasi/Documents/GitHub/vela-oss/tooling/runtime/launcher.ts", "hook"],
  "ceo": { "url": "http://127.0.0.1:8644/p/<profile>/webhooks/vela-ceo", "secret": "<same as the Hermes route>" }
}
```

CLI (`cli.js`): `sessions`, `start --as <manager> --title "Vela OSS <role> <n>" --prompt …`, `tool --as … --tool … --args '{…}'`, `wake --session … --text …`, `ceo --from … --text …` (any Desktop session can message the CEO this way).

Tests: `node --test vela-bridge/test/` (fakes for Desktop, gate and webhook). `vela-bridge/verify-build.js` checks at patch time that the build still has what the adapter needs.
