# Vela bridge

Lets the Vela CEO (a Hermes agent) and the Vela dispatcher drive Code-tab sessions in Claude-RTL, Yair's own window, with Desktop's own session tools. Added by `./patch.sh --install` after the session patches (`VELA_BRIDGE=0` skips it).

- **Tap** (`tap.js`, started by `boot.js` from one line appended to the chunk that exports `claudeCodeSessionManager`): HTTP on `127.0.0.1:47840`, `Authorization: Bearer <token>`. Port, token and the CEO block (webhook / inbound, `callerId`, `watch*`; not the gate or the registry path, see below) live in `~/Library/Application Support/Claude/vela-bridge.json` (mode 0600, created on first start, re-read every few seconds).
- **Desktop adapter** (`desktop.js`): finds the session manager and the `ccd_session` / `ccd_session_mgmt` tool servers at runtime by stable strings and runs tools through their own `handleToolCall`, acting as a given session. `start_session` as manager M therefore creates a real child of M: nested under M in the sidebar, M woken when it ends a turn.

| Route | Does |
|---|---|
| `GET /v1/sessions` | every session: id, title, state (running / idle / archived), parent, last activity, model, effort, cwd |
| `POST /v1/tool {as, tool, args}` | one session tool as session `as`: `start_session`, `send_message`, `list_sessions`, `get_session`, `set_session_title`, `set_session_model`, `set_session_effort`, `archive_session`, `unarchive_session`, `stop_session`, `get_usage` (read-only plan limits, as the usage card shows them), `detach_session` (to the top level), `list_sections`, `move_sessions` (Desktop's own `ccd_sidebar` tools; need the app window). `delete_session` and `clear_session` are refused (they stay with Yair) |
| `POST /v1/wake {session_id, text}` | message into a session the way the app's own wakes are sent (not a person turn); the text starts with the credential the bridge checked, `[bridge: dispatcher]` or `[bridge: bridge token]` (also on `send_message` through `/v1/tool`) |
| `POST /v1/ceo {from, text, idempotency_key?}` | to the CEO's Vela conversation (`from` shown as written only for the dispatcher, else `unverified: <from>`): the VELA-640 inbound route when `ceo.inbound` is set (answers `admitted` or `queued`), else the Hermes Generic-V2 signed webhook to `ceo.url` |
| `POST /v1/start {title, prompt, section_id?, via?, cwd?, model?, effort?}` | a top-level session for the CEO: `start_session` as `via` (else config `starter`, a session id; through the launcher gate), `detach_session` to the top level, `move_sessions` into `section_id` (a failed section move is a warning). CLI: `start --section <id> --title … --prompt … [--via <id>]` |
| `POST /v1/reparent {session_id, to_session_id\|null}` | Desktop's "Nest under" (`manager.setDisplayParent`; null un-nests). Desktop refuses a side session that is not detached, itself, or a missing target; the bridge also refuses loops. CLI: `reparent --session <id> (--to <id> \| --top)` |
| `POST /v1/section {session_ids, section_id}` | Desktop's "Move to section" (`ccd_sidebar` `move_sessions`). CLI: `section --session <id>[,<id>] --section <id>` |

Turn-end watcher (every 5 s): when a top-level session in the CEO's lineage goes from running to idle (lineage = open entries of the launcher registry `~/.vela/registry.json` (compiled in at install, see below), whose parent chain reaches `ceo.callerId`; CEO entries never; nothing is relayed without `ceo.callerId` or a readable registry; an optional `ceo.watchTitlePrefix` narrows it further), its `lastTurnReport` (≤1500 chars) goes to `ceo.url` as `vela_desktop_message` with `from` = title and a stable `x-request-id` per turn (3 tries). `ceo.watch: false` turns it off. A display parent ("Nest under") is shown as the session's parent in `/v1/sessions`. An un-nest (`/v1/reparent` to null) is reported to the launcher with `ceo.callerId` as caller, so the session stays the CEO's direct report.

`start_session` first runs the gate command (the Vela launcher: `[<node>, <gate dir>/tooling/runtime/launcher.ts, "hook"]`) with the same JSON a Claude Code PreToolUse hook gets plus `vela_caller_id`; a deny is returned as 403 and nothing starts. After a start the gate gets the PostToolUse JSON with the result.

**Gate and registry are compiled in at install.** The install (`vela-bridge.sh`, from `patch.sh --install`) writes `vela-bridge/install-paths.js` into the build (`write-install-paths.js`): the absolute node path (`VELA_NODE`, default `~/.local/bin/node`), the vela-oss gate folder (`VELA_GATE_DIR`, default `~/Documents/GitHub/vela-oss-gate`) and the launcher registry (`$VELA_STATE_DIR/registry.json`, default `~/.vela/registry.json`), read from the environment at that moment. A contributor who works from another clone sets `VELA_GATE_DIR` (and `VELA_NODE`, `VELA_STATE_DIR` if needed) before `./patch.sh --install`, the same variables the vela-oss hooks read. A value that is not there yet (node or launcher missing) only warns; relative values are not used. The live config cannot change them: the config keys `gate` and `ceo.registryFile` are ignored (one log line, "ignored (compiled at install)"). A build without `install-paths.js` (an old install) uses the defaults above, never the config. To change them: set the variables and reinstall.

```json
{
  "port": 47840,
  "token": "…generated…",
  "ceo": { "url": "http://127.0.0.1:8644/p/<profile>/webhooks/vela-ceo", "secret": "<same as the Hermes route>" }
}
```

VELA-640 inbound (primary; replaces the webhook + LLM relay job when present): `"ceo": { "callerId": "hermes:<profile>", "inbound": { "url": "http://127.0.0.1:<Vela Bridge port>/agent-tools/v1/inbound", "tokenFile": "<Vela Bridge state>/agent-tools/<agent uuid>.token", "conversationId": "<uuid>" } }`. Turn ends and `/v1/ceo` go through a persistent outbox (`~/.vela/vela-bridge-outbox.json`, 0600) and reach Hermes as a hidden internal turn with the report text byte for byte (≤ 15000 UTF-8 bytes; no LLM on the way). The url must be http on loopback (enforced); the token is read from `tokenFile` (must be 0600) on every call and never written to this file, a log or a report; redirects are not followed. 200 = done; 202/429/5xx/network = retried with the same key (5 s .. 5 min backoff); 401/403/404 or a refused config = held and retried every 5 min with an alert; 400/409/413/422 or 24 h without a 200 = moved to `~/.vela/vela-bridge-dead-letter.jsonl` (0600) with an alert. Alerts: `~/.vela/logs/vela-bridge-alerts.log` (one line per new problem) and `~/.vela/status/vela-bridge-inbound.json` (`state` ok/alert, `pending`, `dead_letters`). The handled-turn map is kept in the outbox file, so a turn that ended just before a Desktop restart is still reported.

CLI (`cli.js`): `sessions`, `start --as <manager> --title "Vela OSS <role> <n>" --prompt …`, `tool --as … --tool … --args '{…}'`, `wake --session … --text …`, `ceo --from … --text …` (any Desktop session can message the CEO this way).

Tests: `node --test vela-bridge/test/` (fakes for Desktop, gate and webhook). `vela-bridge/verify-build.js` checks at patch time that the build still has what the adapter needs.
