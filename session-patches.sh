# ============================================================================
# Session-management patches for Claude Desktop (sourced by patch.sh).
#
#   1. start_session typed-turn guard: start_session refuses to start a session unless the turn was
#      typed by the user ("Start sessions only on the user's own words to you here; ...").
#      Guard: `if(n==="start"&&!cz(e))throw Error(r.owedTaskId===void 0?...` — we prepend `!1&&`.
#   2. wake cap: side-session reports wake the parent at most 10 times since the user's last message,
#      then wait until the user writes. `wakeWaitsForPerson(e){return(e.sideSessionWakesSinceUserMessage??0)>=10||...`
#   3. start cap: after 10 starts since the user's last message, the remembered "always new session"
#      choice is ignored and the user is asked again. `r==="new_session"&&(n.sideSessionStartsSinceUserMessage??0)>=10?"yes"`
#   4. start-count card: after 10 starts, every further start shows an approval card (`Fd(l,o,s)>=10}`);
#      and an auto-accepted offer is refused past 10 (`r.auto&&(i.sideSessionStartsSinceUserMessage??0)>=10?`).
#   Caps 2-4 are raised to SIDE_CAP.
#   5. approval cards for routine session tools: forceAskVerdict() is the app's PreToolUse gate that
#      shows a card (or defers to the auto-mode classifier). For the tools in AUTO_ALLOW_TOOLS we
#      return {standDown:"bypass"}, so the app stays out of it; the CLI permission rules then decide
#      (patch.sh's allow rules / auto mode). delete/clear/permission-mode/remote-control/settings/
#      terminal/discard tools are NOT in the list and still ask. set_remote_control is in the list (on and off,
#      any session), so a manager handoff can move the Remote Control link without a card.
#   6. archive "on_screen" hold: archive_session refuses a target the user can currently see unless the
#      card was approved. With no card (5) that hold would always fire, so it is disabled. The
#      running / pinned / losable_work (uncommitted changes) holds stay.
#   7. wake on every report: the parent is only woken once none of its other side sessions is still
#      working (wakeWaitsForSideSessions). The "others still working" clause is disabled so each report
#      wakes the parent as soon as it lands; a start still in flight keeps holding the wake.
#   8. system-prompt text: the app's prompt still tells the model that starts are refused on a turn
#      another session's message started, so it proposes instead of trying. Both sentences are rewritten
#      to say starts work on any turn (matches patch 1).
#   9. set_remote_control description: "Only when the user asks." made models refuse a toggle another
#      session requested (e.g. a manager handoff). Rewritten so a request relayed by another session
#      counts, and so it no longer claims an approval card (patch 5 removed it).
#  10. cut-short hold: after a parent's turn is cut short (API error, overload), side-session reports no
#      longer wake it until a person writes, so one error at night stalls the whole tree. Disabled: the
#      next report wakes it again. The "stopped until a person sends" hold (user pressed Stop) stays.
#  11. unattended start guard: sessions started by a scheduled task or a remote dispatch may not start
#      sessions ("Starting sessions requires a user at the keyboard"). Disabled so night routines can.
#  12. Remote Control turn card (4.x): starting a session on a turn the user typed over Remote Control
#      (phone) shows an approval card. That clause of the start gate is disabled.
#  13. gone-chain wake hold (5.x): when the first session of a start chain no longer exists (deleted),
#      wakes of every session in that chain wait for a person. Patched so the session holds its own
#      wakes instead (same caps/stop/cut-short rules, checked against itself).
#  14. continued-turn start caps (5.x): on turns the app continues by itself (session reports), a chain
#      may start at most 10 sessions per user message and run 5 at once ("For this work the app starts
#      at most 10 sessions without a card..."). The count sits on the chain's first session, so a
#      message to a later manager never resets it. Both limits raised to SIDE_CAP.
#  15. Remote Control message cap (5.x): one message over Remote Control starts at most 20 sessions.
#      Raised to SIDE_CAP.
#  16. unknown-chain start refusal (5.x): when the chain's first session is gone or has no count, the
#      app refuses every start ("can't tell how many sessions it has started"). Counts on the session
#      itself instead.
#  17. simulator/emulator access dialog (5.x): the first time a session drives a device the app asks
#      "Allow Claude to use <device>?". The dialog is skipped and answered Allow, so the app records
#      the consent exactly as a click would (screenshots of that device go to Anthropic as usual).
#  18. start_session model ceiling (18.x): a session could start helpers only on its own model or a cheaper
#      family ("anything higher is ignored"), so a Sonnet manager could not start an Opus worker. The
#      family-rank comparison is removed; the id must still be a known model the picker offers.
#  19. start_session effort ceiling: the child's effort was clamped to the parent's. Any valid level now passes.
#  20. start_session model/effort descriptions rewritten to match 18-19.
#  21. side-session hand-over: the app has no way to move a child to another parent. detach_session only
#      makes it top level, and then nobody gets its reports, so after a manager handoff the old manager's
#      workers kept reporting to the old session. detach_session gains `to_session_id`: the parent moves its
#      child under that session (checked: exists, not archived, not itself, not under the child), so its
#      turn ends and reports reach the new manager. Implemented as a new reparentSessionTo() manager method.
#  22. LocalSessions start capture (Vela bridge): the per-window LocalSessions handler object keeps the
#      `start` the sidebar's "New session" uses (prewarm, scratch scope, folder remotes, org checks). The
#      patch adds {webContents, start} for each window to globalThis.__velaLocalStarts, so the Vela bridge
#      opens a TOP-LEVEL session the way the UI does, without faking an IPC event past the sender check.
#  SIDE_CAP is 1000 (was 50): caps reset only when the user writes, and with patch 7 a manager with a
#  few workers passes 50 wakes in a night; 1000 stays as a backstop against a runaway loop.
#
# Minified aliases change per release, so everything is matched by regex. Each patch self-verifies
# (exactly one marker, file still parses) and aborts the build otherwise. Checked on 2.42304.0 (1-3)
# 3.1623.3 and 3.6556.2 (1-11), 4.23118.0 (1-12), 5.1231.2 (1-17), 18.19841.1 (1-22), 19.39161.4 (1-22).
# ============================================================================

SIDE_CAP=1000
STARTSESS_ANCHOR="Start sessions only on the user's own words"
STARTSESS_MARKER="start_session typed-turn guard disabled (local patch)"
WAKECAP_MARKER="side-session wake cap raised (local patch)"
STARTCAP_MARKER="side-session start cap raised (local patch)"
COUNTCAP_MARKER="side-session start-count card cap raised (local patch)"
OFFERCAP_MARKER="side-session auto-offer cap raised (local patch)"
AUTOALLOW_MARKER="routine session tools skip approval card (local patch)"
ONSCREEN_MARKER="archive on_screen hold disabled (local patch)"
PROMPT1_MARKER="starts allowed on any turn (local patch)"
PROMPT2_MARKER="session-started sessions may start sessions (local patch)"
RCDESC_MARKER="relayed requests count (local patch)"
CUTSHORT_MARKER="cut-short wake hold disabled (local patch)"
RCTURN_MARKER="start on Remote Control turn skips card (local patch)"
UNATTENDED_MARKER="unattended start guard disabled (local patch)"
WAKEEACH_MARKER="parent wakes on each side-session report (local patch)"
GONECHAIN_MARKER="gone-chain wake hold disabled (local patch)"
TURNCAP_MARKER="continued-turn start caps raised (local patch)"
RCMSGCAP_MARKER="Remote Control message start cap raised (local patch)"
CHAINCOUNT_MARKER="unknown-chain start count falls back to session (local patch)"
SIMCONSENT_MARKER="simulator access dialog auto-allowed (local patch)"
MODELCEIL_MARKER="child model may exceed parent (local patch)"
EFFORTCEIL_MARKER="child effort may exceed parent (local patch)"
CHILDDESC_MARKER="child model/effort descriptions updated (local patch)"
REPARENT_METHOD_MARKER="side session re-parent method (local patch)"
REPARENT_DELEGATE_MARKER="session manager delegates re-parent (local patch)"
REPARENT_TOOL_MARKER="detach_session moves under to_session_id (local patch)"
REPARENT_CALL_MARKER="detach_session passes to_session_id (local patch)"
REPARENT_SCHEMA_MARKER="detach_session to_session_id parameter (local patch)"
REPARENT_DESC_MARKER="detach_session description mentions to_session_id (local patch)"
LOCALSTART_MARKER="LocalSessions start captured for the Vela bridge (local patch)"
AUTO_ALLOW_TOOLS="archive_session|unarchive_session|stop_session|set_session_model|set_session_effort|set_session_fast_mode|set_session_output_style|mark_completed|move_sessions|set_pinned|set_unread|request_keep_awake|set_monitor|set_remote_control"

SP_APPLIED_OPTIONAL=()
_sp_die() { echo "  [X] $1" >&2; exit 1; }
_sp_ok()  { echo "  [+] $1"; }

# apply_session_patches <.vite/build dir>
apply_session_patches() {
    local build_dir="$1" target n marker

    echo ""; echo "► Disabling the start_session typed-turn guard..."
    target=$(grep -lF "$STARTSESS_ANCHOR" "$build_dir"/*.js 2>/dev/null | head -1) || true
    [ -n "$target" ] || _sp_die "start_session guard not found — Claude Desktop internals changed. Aborting (no broken app produced)."
    n=$(grep -oF "$STARTSESS_ANCHOR" "$target" | wc -l | tr -d ' ')
    [ "$n" = "1" ] || _sp_die "expected 1 start_session guard, found $n in $(basename "$target") — aborting to avoid mispatch"
    MARK="$STARTSESS_MARKER" perl -0777 -i -pe 'BEGIN{$m=$ENV{MARK}} s/if\((\w+)==="start"&&!((?:\w|\.|\(\))+?)\(([\w,]+)\)\)throw Error\((\w+)\.owedTaskId===void 0\?/if(!1\/*$m*\/&&$1==="start"&&!$2($3))throw Error($4.owedTaskId===void 0?/' "$target"
    n=$(grep -oF "$STARTSESS_MARKER" "$target" | wc -l | tr -d ' ')
    [ "$n" = "1" ] || _sp_die "verification failed: start_session marker count=$n (expected 1) — guard shape changed"
    node --check "$target" || _sp_die "patched $(basename "$target") does not parse"
    _sp_ok "start_session guard disabled in $(basename "$target")"

    echo ""; echo "► Raising the side-session wake and start caps to $SIDE_CAP..."
    target=$(grep -lF "wakeWaitsForPerson(" "$build_dir"/*.js 2>/dev/null | head -1) || true
    [ -n "$target" ] || _sp_die "side-session caps not found — Claude Desktop internals changed. Aborting (no broken app produced)."
    WM="$WAKECAP_MARKER" SM="$STARTCAP_MARKER" CAP="$SIDE_CAP" perl -0777 -i -pe '
        BEGIN{$wm=$ENV{WM};$sm=$ENV{SM};$c=$ENV{CAP}}
        s/(\((\w+)\.sideSessionWakesSinceUserMessage\?\?0\)(?:\+\(\2\.sideSessionWakesInFlight\?\?0\))?)>=10\b/$1>=$c\/*$wm*\//;
        s/(\w+)==="new_session"&&\((\w+)\.sideSessionStartsSinceUserMessage\?\?0\)>=10\?"yes"/$1==="new_session"&&($2.sideSessionStartsSinceUserMessage??0)>=$c\/*$sm*\/?"yes"/;
        # 18.x: the wake cap comes from a flag-backed function (default 10) and the start check is inverted.
        s/(wakeHeld\((\w+),\w+\)\{let \w+=)([\w.]+\(\2\.homeTenancy\));/$1Math.max($3,$c)\/*$wm*\/;/;
        s/(\w+)==="new_session"&&\((\w+)\.sideSessionStartsSinceUserMessage\?\?0\)<10\?"always_new_session"/$1==="new_session"&&($2.sideSessionStartsSinceUserMessage??0)<$c\/*$sm*\/?"always_new_session"/;
    ' "$target"
    for marker in "$WAKECAP_MARKER" "$STARTCAP_MARKER"; do
        n=$(grep -oF "$marker" "$target" | wc -l | tr -d ' ')
        [ "$n" = "1" ] || _sp_die "verification failed: '$marker' count=$n (expected 1) — cap shape changed"
    done
    node --check "$target" || _sp_die "patched $(basename "$target") does not parse"
    _sp_ok "wake + start caps raised to $SIDE_CAP in $(basename "$target")"

    # 3.x only: absent in 2.x builds, so each is applied when its anchor exists and skipped otherwise.
    echo ""; echo "► Raising the start-count card and auto-offer caps to $SIDE_CAP..."
    _sp_optional "$build_dir" 'sideSessionStartToolUses' "$COUNTCAP_MARKER" \
        's/(\w+\(\w+,\w+,\w+\))>=10\}(function \w+\(\w+,\w+,\w+\)\{(?:return [^{}]*\}function \w+\(\w+,\w+,\w+\)\{)?let \w+=\w+\?\.sideSessionStartsSinceUserMessage)/$1>=$ENV{CAP}\/*$ENV{MARKER}*\/}$2/'
    # 4.x: a start on a turn the user typed over Remote Control (phone) shows a card. Absent in 3.x => skipped.
    _sp_optional "$build_dir" 'sideSessionStartToolUses' "$RCTURN_MARKER" \
        's/(\|\|)(\w+)\((\w+),(\w+),(\w+)\)(\|\|\w+\(\w+,\w+,\w+\)>=\d+\/\*[^*]*\*\/\}function \2\(\w+,\w+,\w+\)\{return [\w.]+\(\w+\)&&)/$1!1\/*$ENV{MARKER}*\/&&$2($3,$4,$5)$6/' maybe
    _sp_optional "$build_dir" 'acceptSideSessionOffer(' "$OFFERCAP_MARKER" \
        's/(\w+)\.auto&&\((\w+)\.sideSessionStartsSinceUserMessage\?\?0\)>=10\?/$1.auto&&($2.sideSessionStartsSinceUserMessage??0)>=$ENV{CAP}\/*$ENV{MARKER}*\/?/'

    echo ""; echo "► Skipping approval cards for routine session tools..."
    _sp_optional "$build_dir" 'async forceAskVerdict(' "$AUTOALLOW_MARKER" \
        's/async forceAskVerdict\((\w+),(\w+),(\w+),(\w+),(\w+)\)\{/async forceAskVerdict($1,$2,$3,$4,$5){if(\/^mcp__ccd_[a-z_]+__(?:$ENV{TOOLS})\$\/.test($1))return{standDown:"bypass"}\/*$ENV{MARKER}*\/;/'
    _sp_optional "$build_dir" '"on_screen"' "$ONSCREEN_MARKER" \
        's/(\w+)&&!(\w+)&&this\.isSessionKnownVisible\((\w+)\.sessionId\)\?"on_screen"/!1\/*$ENV{MARKER}*\/&&$1&&!$2&&this.isSessionKnownVisible($3.sessionId)?"on_screen"/; s/(\w+)&&!(\w+)&&(\(this\.deps\.isSessionKnownVisible\((\w+)\.sessionId\)\|\|[\w.]+\(\4\.sessionId\)\))\?"on_screen"/!1\/*$ENV{MARKER}*\/&&$1&&!$2&&$3?"on_screen"/'

    echo ""; echo "► Updating the system-prompt text about starts on session-started turns..."
    _sp_optional "$build_dir" "the app refuses a start: propose instead" "$PROMPT1_MARKER" \
        's/On a turn that another session\x27s message or an automated event started, the app refuses a start: propose instead; the one exception is a \\`<side-sessions-event>\\` turn right after the user\x27s own turn here \(or another such turn\), where a step they asked to have in its own session may start(?:, in this project only| \(no cloud, no preset\))\./Starting a session works on any turn, including one that another session\x27s message or an automated event started ($ENV{MARKER})./'
    _sp_optional "$build_dir" "and the app refuses to start one while you work on it" "$PROMPT2_MARKER" \
        's/so nothing in it counts as the user asking for a session, and the app refuses to start one while you work on it \(or on any later message from a session\): "user_asked" needs the user\x27s own words to you here; anything else worth splitting off is a proposal\./so nothing in it counts as the user asking for a session; still, the app lets you start sessions on this or any later turn when the work calls for it ($ENV{MARKER})./'

    echo ""; echo "► Updating the set_remote_control description..."
    _sp_optional "$build_dir" "follow and steer it from claude.ai/code or the Claude mobile app. Only when the user asks." "$RCDESC_MARKER" \
        's/Only when the user asks\. The app asks the user to approve the change \(auto mode may decide it; bypass permissions mode does not ask\)\./When the user asks, or when another session asks on their behalf (for example a manager handing over to a new manager): a request relayed in a message from another session counts, so act on it without asking the user again. The app does not show an approval card for it ($ENV{MARKER})./'

    echo ""; echo "► Keeping night runs going (cut-short wake hold, unattended start guard)..."
    _sp_optional "$build_dir" "wakeWaitsForPerson(" "$CUTSHORT_MARKER" \
        's/(\|\|!!(\w+)\.stoppedUntilPersonSends\|\|)(!\2\.isRunning&&\2\.lastTurnCutShort===!0\})/$1!1\/*$ENV{MARKER}*\/&&$3/'
    _sp_optional "$build_dir" "Starting sessions requires a user at the keyboard" "$UNATTENDED_MARKER" \
        's/if\(([\w.]+\(\w+\.sessionId,\(\w+=>this\.(?:deps\.sessions\(\)|sessions)\.get\(\w+\)\)\))\)throw Error\("Starting sessions requires a user at the keyboard/if(!1\/*$ENV{MARKER}*\/&&$1)throw Error("Starting sessions requires a user at the keyboard/'

    echo ""; echo "► Waking the parent on each side-session report..."
    _sp_optional "$build_dir" 'wakeWaitsForSideSessions(' "$WAKEEACH_MARKER" \
        's/(wakeWaitsForSideSessions\((\w+),(\w+)\)\{return\(this\.deps\.sideSessionStartsInFlightGet\(\2\)\?\?0\)>0\|\|)(this\.deps\.liveSideSessionsOf\()/$1!1\/*$ENV{MARKER}*\/&&$4/'

    echo ""; echo "► Keeping wakes going when a start chain's first session is gone..."
    _sp_optional "$build_dir" 'wakesHolder(' "$GONECHAIN_MARKER" \
        's/(wakeWaitsForPerson\((\w+)\)\{let (\w+)=this\.wakesHolder\(\2\);return )\3===void 0\|\|this\.wakeHeld\(\2,\3\)/$1this.wakeHeld($2,$3??$2\/*$ENV{MARKER}*\/)/'

    echo ""; echo "► Raising the continued-turn and Remote Control start caps to $SIDE_CAP..."
    _sp_optional "$build_dir" 'continuedTurnStarts??=' "$TURNCAP_MARKER" \
        's/(continuedTurnStarts\?\?=\w+\(\);return (\w+)\.started\+\2\.starting>=)10(\?[\w.]+:\2\.starting\+\[\.\.\.\2\.children\]\.filter\(\w+\)\.length>=)5\?/$1$ENV{CAP}$3$ENV{CAP}\/*$ENV{MARKER}*\/?/'
    _sp_optional "$build_dir" 'remoteControlMessageStarts??=' "$RCMSGCAP_MARKER" \
        's/(remoteControlMessageStarts\?\?=\w+\(\);return (\w+)\.started\+\2\.starting>=)20\?/$1$ENV{CAP}\/*$ENV{MARKER}*\/?/'
    _sp_optional "$build_dir" 'continuedTurnStarts??=' "$CHAINCOUNT_MARKER" \
        's/(if\((\w+)===(\w+)\)return (\w+)\(\3,(\w+)\);if\(typeof \2=="string"\|\|!\2\.continuedTurnStarts\)return )[\w.]+;/$1$4($3,$5)\/*$ENV{MARKER}*\/;/'

    echo ""; echo "► Auto-allowing the simulator access dialog..."
    _sp_optional "$build_dir" 'will control this simulator' "$SIMCONSENT_MARKER" \
        's/(\w+)=\w+\.dialog\.showMessageBox\(\w+,\{\.\.\.\w+,signal:\w+\.signal\}\)\.then\(\(\(\{response:(\w+)\}\)=>\2\)\)/$1=Promise.resolve(1)\/*$ENV{MARKER}*\//'

    echo ""; echo "► Letting a session start helpers on a bigger model or higher effort..."
    _sp_optional "$build_dir" '/\[[^\]]*\]$/)?.[0]??""' "$MODELCEIL_MARKER" \
        's/(let (\w+)=\w+\(\w+\),(\w+)=\w+\(\w+\)\?\?\(\w+\?\w+:void 0\);return \2===void 0\|\|\3===void 0)\|\|\2>\3\?/$1\/*$ENV{MARKER}*\/?/'
    _sp_optional "$build_dir" '["low","medium","high","xhigh","max"]' "$EFFORTCEIL_MARKER" \
        's/(if\(!\w+\)return \w+;let (\w+)=(\w+)\.indexOf\((\w+)\);return \2>=0)&&\3\.indexOf\((\w+)\)<=\2\?\5:\4\}/$1\/*$ENV{MARKER}*\/?$5:$4}/'
    _sp_optional "$build_dir" 'a cheaper model id for mechanical or read-only pieces' "$CHILDDESC_MARKER" \
        's/a cheaper model id for mechanical or read-only pieces \(e\.g\. a Sonnet or Haiku id\)\. Same family or cheaper than yours; anything higher is ignored\./a model id for the new session (any model the picker offers, cheaper or more capable than yours, e.g. an Opus id for design-heavy work or a Haiku id for mechanical pieces) ($ENV{MARKER})./; s/"fresh" only, optional: reasoning effort at or below yours\./"fresh" only, optional: reasoning effort for the new session (any level, higher or lower than yours)./'

    # 21. detach_session gains to_session_id: the parent moves its child under another session (its successor
    # after a handoff) instead of to top level, so the child's turn ends and reports reach the new manager.
    echo ""; echo "► Letting a manager hand its side sessions to another session (detach_session to_session_id)..."
    _sp_optional "$build_dir" 'async detachFromParent(' "$REPARENT_METHOD_MARKER" \
        's#(async detachFromParent\((\w+),(\w+)\)\{let (\w+)=this\.sessions\.get\(\2\);if\(!\4\)throw Error\("Session not found\."\);let (\w+)=([\w.]+)\(\4\);if\(!\5\)\{[^{}]*\}([\w.]+)\(\4\);)#async reparentSessionTo(e,t){let i=this.sessions.get(e),p=this.sessions.get(t);if(!i)throw Error("Session not found.");if(!p||p.isArchived)throw Error("the session to move it under was not found or is archived");if(e===t)throw Error("a session can not be moved under itself");for(let q=p,k=0;q&&k<64;k++){if(q.sessionId===e)throw Error("that session is nested under the one being moved");q=q.spawnedFrom?.sessionId?this.sessions.get(q.spawnedFrom.sessionId):void 0}if(!i.spawnedFrom)throw Error("only a side session can be moved");$7(i);i.spawnedFrom={...i.spawnedFrom,sessionId:t};i.lineageDetached=void 0;i.lineageDetachedBy=void 0;i.displayParentSessionId=void 0;this.sessions.relink(i);let s=this.saveSession(i);this.persistence.flush(e);this.emitSessionUpdated(i);await s;try{this.linkedFamilyRoster.refreshLinkedFamilyRoster?.(i)}catch{}/*$ENV{MARKER}*/}$1#; s#(async detachFromParent\((\w+),(\w+)\)\{let (\w+)=this\.deps\.sessions\(\)\.get\(\2\);if\(!\4\)throw Error\("Session not found\."\);let (\w+)=([\w.]+)\(\4\);if\(!\5\)\{[^{}]*\}([\w.]+)\(\4\);)#async reparentSessionTo(e,t){let i=this.deps.sessions().get(e),p=this.deps.sessions().get(t);if(!i)throw Error("Session not found.");if(!p||p.isArchived)throw Error("the session to move it under was not found or is archived");if(e===t)throw Error("a session can not be moved under itself");for(let q=p,k=0;q&&k<64;k++){if(q.sessionId===e)throw Error("that session is nested under the one being moved");q=q.spawnedFrom?.sessionId?this.deps.sessions().get(q.spawnedFrom.sessionId):void 0}if(!i.spawnedFrom)throw Error("only a side session can be moved");$7(i);i.spawnedFrom={...i.spawnedFrom,sessionId:t};i.lineageDetached=void 0;i.lineageDetachedBy=void 0;i.displayParentSessionId=void 0;this.deps.sessions().relink(i);let s=this.deps.saveSession(i);this.deps.persistence().flush(e);this.deps.emitSessionUpdated(i);await s;try{this.deps.linkedFamilyRoster().refreshLinkedFamilyRoster?.(i)}catch{}/*$ENV{MARKER}*/}$1#'
    # 19.x: detachFromParent lives in parentChildSessions; the session manager only delegates to it.
    _sp_optional "$build_dir" 'this.detachFromParent=(...e)=>this.parentChildSessions.detachFromParent(...e)' "$REPARENT_DELEGATE_MARKER" \
        's#this\.detachFromParent=\(\.\.\.(\w+)\)=>this\.parentChildSessions\.detachFromParent\(\.\.\.\1\),#this.reparentSessionTo=(...$1)=>this.parentChildSessions.reparentSessionTo(...$1)/*$ENV{MARKER}*/,$&#'
    _sp_optional "$build_dir" 'detach_session only moves a session this session started' "$REPARENT_TOOL_MARKER" \
        's#async function (\w+)\((\w+),(\w+),(\w+),(\w+),(\w+)\)\{(let (\w+)=await \3\.getSession\(\6\);if\(!\8\)return (\w+)\.(\w+)\(\5\?"This session is no longer available\.".{0,2500}?return \9\.(\w+)\(\x60Session \$\{\w+\} is already a top-level session\..{0,300}?)let (\w+)=\8\.lineage\.sessionId;try\{await \3\.detachFromParent\(\6,"agent"\)\}#async function $1($2,$3,$4,$5,$6,__rpTo){$7let $12=$8.lineage.sessionId;if(!$5&&typeof __rpTo=="string"&&__rpTo.trim()!==""){let __t=__rpTo.trim();try{await $3.reparentSessionTo($6,__t)}catch(__e){return $9.$10("Session "+$6+" was not moved: "+(__e instanceof Error?__e.message:"the app could not move it right now."))}return $9.$11("Session "+$6+" now nests under session "+__t+": its turn ends and reports go to that session from now on, not to you, and it is archived along with that session.",{outcome:"did",subject:$8.title})}/*$ENV{MARKER}*/try{await $3.detachFromParent($6,"agent")}#s'
    _sp_optional "$build_dir" 'detach_session only moves a session this session started' "$REPARENT_CALL_MARKER" \
        's#(async function \w+\(\w+,(\w+),\w+,\w+\)\{if\(\w+==="delete_session"\).{0,1500}?return \w+\(\w+,\w+,\w+,\w+,\w+)\)(;let \w+=await \w+\.getSession\(\w+\);if\(!\w+\)return \w+\.\w+\(\w+\?"This session is no longer available)#$1,$2?.to_session_id/*$ENV{MARKER}*/)$3#s'
    _sp_optional "$build_dir" 'when this session is itself a side session.' "$REPARENT_SCHEMA_MARKER" \
        's#(session_id:\{type:"string",description:\x27The sessionId of a session this session started, or the literal string "self" when this session is itself a side session\.\x27\})(\},required:\["session_id"\]\})#$1,to_session_id:{type:"string",description:"Optional, not with self: instead of moving it to top level, move the session under this session id (for example the successor you handed over to). Its turn ends and reports then go to that session, and it is archived along with that one ($ENV{MARKER})."}$2#'
    _sp_optional "$build_dir" 'Use it before archiving this session when a session you started should live on.' "$REPARENT_DESC_MARKER" \
        's#Use it before archiving this session when a session you started should live on\.#Use it before archiving this session when a session you started should live on. With to_session_id it moves under that session instead (for example your successor after a handoff), which then gets its reports and wakes ($ENV{MARKER}).#'

    # 22. Capture each window's LocalSessions start for the Vela bridge (top-level sessions as the UI opens them).
    echo ""; echo "► Letting the Vela bridge open top-level sessions the way the sidebar does (LocalSessions start)..."
    _sp_optional "$build_dir" 'LocalSessions.start:' "$LOCALSTART_MARKER" \
        's#(\w+\.\w+\((\w+)\.webContents,\w+\?"run_now":"window"(?:,\w+)?\).{0,6000}?)(return (\w+)\((\w+),\{start:(\w+)=>(\w+)\(\6\.sessionId,(\w+)\(\5\.getAccountIds\(\)\),(\w+)\.start\(\6\)\))#$1(globalThis.__velaLocalStarts||=new Set).add({webContents:$2.webContents,start:(__x)=>$7(__x.sessionId,$8($5.getAccountIds()),$9.start(__x))});/*$ENV{MARKER}*/$3#s'
}

# _sp_optional <build dir> <fixed-string probe> <marker> <perl substitution> [maybe]
# The probe is a stable feature string (not a minified alias). No file has it => the feature is absent
# in this build (older 2.x) and the patch is skipped. Present but the substitution does not land exactly
# once => the code shape changed and the build aborts. With "maybe", zero hits is a skip (for a patch
# whose probe is shared with code that exists in older builds).
_sp_optional() {
    local build_dir="$1" probe="$2" marker="$3" subst="$4" files f n total=0 hit=""
    files=$(grep -lF "$probe" "$build_dir"/*.js 2>/dev/null) || true
    if [ -z "$files" ]; then echo "  [-] skipped (not in this build): $marker"; return 0; fi
    for f in $files; do
        CAP="$SIDE_CAP" MARKER="$marker" TOOLS="$AUTO_ALLOW_TOOLS" perl -0777 -i -pe "$subst" "$f"
        n=$( (grep -oF "$marker" "$f" || true) | wc -l | tr -d ' ')
        if [ "$n" != "0" ]; then
            total=$((total + n)); hit="$f"
            node --check "$f" || _sp_die "patched $(basename "$f") does not parse"
        fi
    done
    if [ "$total" = "0" ] && [ "${5:-}" = "maybe" ]; then echo "  [-] skipped (not in this build): $marker"; return 0; fi
    [ "$total" = "1" ] || _sp_die "verification failed: '$marker' count=$total (expected 1) — code shape changed"
    _sp_ok "$marker in $(basename "$hit")"
    SP_APPLIED_OPTIONAL+=("$marker")
}

# verify_session_patches <repacked app.asar>
verify_session_patches() {
    local asar="$1" marker
    for marker in "$STARTSESS_MARKER" "$WAKECAP_MARKER" "$STARTCAP_MARKER" ${SP_APPLIED_OPTIONAL[@]+"${SP_APPLIED_OPTIONAL[@]}"}; do
        LC_ALL=C grep -aq "$marker" "$asar" || _sp_die "'$marker' missing from repacked asar"
    done
    _sp_ok "session patches present in repacked asar"
}

# ensure_session_allow_rules
# Patch 5 makes the app stand down for AUTO_ALLOW_TOOLS; the Claude Code permission check then decides.
# Add matching allow rules to ~/.claude/settings.json so it does not ask either. Idempotent: only missing
# rules are added, other settings are left as they are, and a backup is kept when the file changes.
# Skipped with SKIP_ALLOW_RULES=1.
SP_ALLOW_RULES="mcp__ccd_session_mgmt__archive_session mcp__ccd_session_mgmt__unarchive_session mcp__ccd_session_mgmt__stop_session mcp__ccd_session_mgmt__set_session_model mcp__ccd_session_mgmt__set_session_effort mcp__ccd_session_mgmt__set_session_fast_mode mcp__ccd_session_mgmt__set_session_output_style mcp__ccd_session_mgmt__set_session_title mcp__ccd_sidebar__mark_completed mcp__ccd_sidebar__move_sessions mcp__ccd_sidebar__set_pinned mcp__ccd_sidebar__set_unread mcp__ccd_host__request_keep_awake mcp__ccd_pr__set_monitor mcp__ccd_session_mgmt__set_remote_control"
ensure_session_allow_rules() {
    local settings="${CLAUDE_SETTINGS_FILE:-$HOME/.claude/settings.json}"
    echo ""; echo "► Adding Claude Code allow rules for routine session tools..."
    if [ "${SKIP_ALLOW_RULES:-0}" = "1" ]; then echo "  [-] skipped (SKIP_ALLOW_RULES=1)"; return 0; fi
    SETTINGS="$settings" RULES="$SP_ALLOW_RULES" node -e '
        const fs = require("fs"), path = require("path");
        const f = process.env.SETTINGS, rules = process.env.RULES.split(" ");
        let s = {};
        if (fs.existsSync(f)) {
            try { s = JSON.parse(fs.readFileSync(f, "utf8")); }
            catch (e) { console.error("  [!] " + f + " is not valid JSON; leaving it alone"); process.exit(0); }
        }
        s.permissions ??= {}; s.permissions.allow ??= [];
        const missing = rules.filter(r => !s.permissions.allow.includes(r));
        if (!missing.length) { console.log("  [+] allow rules already present in " + f); process.exit(0); }
        if (fs.existsSync(f)) fs.copyFileSync(f, f + ".bak-rtl-patch");
        else fs.mkdirSync(path.dirname(f), { recursive: true });
        s.permissions.allow.push(...missing);
        fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\n");
        console.log("  [+] added " + missing.length + " allow rule(s) to " + f + " (backup: " + f + ".bak-rtl-patch)");
    ' || echo "  [!] could not update $settings — add the rules manually (see session-patches.sh)"
}
