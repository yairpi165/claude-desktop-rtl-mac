# shellcheck shell=bash
# ============================================================================
# Vela bridge (sourced by patch.sh, after the session patches).
#
# Copies vela-bridge/{boot,tap,desktop,paths}.js into .vite/build/vela-bridge/ and appends one
# guarded line to the chunk that exports claudeCodeSessionManager, so the main process starts a
# loopback HTTP API (127.0.0.1, bearer token in ~/Library/Application Support/Claude/vela-bridge.json,
# mode 0600) that lets the Vela CEO (Hermes) and the Vela dispatcher drive Code-tab sessions with
# Desktop's own session tools: start a child of a given manager session, send messages, set
# title/model/effort, archive/unarchive, stop, list with state. delete_session and clear_session are
# never offered. Skipped with VELA_BRIDGE=0. Checked on 18.19841.1 and 19.39161.4.
# ============================================================================

VELA_BRIDGE="${VELA_BRIDGE-1}"
VELA_BRIDGE_MARKER="vela bridge loader (local patch)"
VELA_BRIDGE_FILES="boot.js tap.js desktop.js paths.js inbound.js permissions.js approval-pin.js"

# apply_vela_bridge <.vite/build dir>
apply_vela_bridge() {
    local build_dir="$1" target n f
    if [ "$VELA_BRIDGE" = "0" ]; then echo "  [-] Vela bridge skipped (VELA_BRIDGE=0)"; return 0; fi
    echo ""; echo "► Adding the Vela bridge..."
    node "$SCRIPT_DIR/vela-bridge/verify-build.js" "$build_dir" || { echo "  [X] Vela bridge: build check failed — aborting (no broken app produced)" >&2; exit 1; }
    mkdir -p "$build_dir/vela-bridge"
    for f in $VELA_BRIDGE_FILES; do cp "$SCRIPT_DIR/vela-bridge/$f" "$build_dir/vela-bridge/$f"; done
    # The approval key is compiled in (approval-pin.js). An inconsistent pin is a build error (the tests catch it
    # first). A pin that differs from the vela-oss gate's approvalKey.json never blocks the install (a reinstall must
    # not wait for anyone): the compiled pin wins and the log says so; vela-oss's own relay idles while it has no key.
    node -e 'const P=require(process.argv[1]);const c=require(process.argv[2]);if(c.fingerprint!==null&&!P.compiledPin())process.exit(3)' \
        "$build_dir/vela-bridge/permissions.js" "$build_dir/vela-bridge/approval-pin.js" \
        || { echo "  [X] Vela bridge: vela-bridge/approval-pin.js is inconsistent (fingerprint is not the SHA-256 of spki)" >&2; exit 1; }
    node -e 'const c=require(process.argv[1]);let g;try{g=JSON.parse(require("fs").readFileSync(process.argv[2],"utf8"))}catch{process.exit(0)}const want=g&&typeof g==="object"?g.fingerprint??null:null;if(want!==c.fingerprint)console.warn("  [!] Vela bridge: the compiled approval key differs from the gate approvalKey.json; the compiled one is used. Commit the same key (or null) to vela-bridge/approval-pin.js and reinstall.")' \
        "$build_dir/vela-bridge/approval-pin.js" "${VELA_GATE_DIR:-$HOME/Documents/GitHub/vela-oss-gate}/tooling/scripts/approvalKey.json" || true
    # The gate command (node + vela-oss gate folder) and the launcher registry are compiled in too (install-paths.js,
    # from VELA_NODE, VELA_GATE_DIR, VELA_STATE_DIR now): the live config cannot name them. A value that is not
    # there yet only warns; a contributor sets VELA_GATE_DIR before the install.
    node "$SCRIPT_DIR/vela-bridge/write-install-paths.js" "$build_dir/vela-bridge/install-paths.js" \
        || { echo "  [X] Vela bridge: could not write install-paths.js" >&2; exit 1; }
    target=$(grep -lF 'exports.claudeCodeSessionManager=' "$build_dir"/index.chunk-*.js | head -1)
    if ! grep -qF "$VELA_BRIDGE_MARKER" "$target"; then
        printf '\n;try{require("./vela-bridge/boot.js")(__dirname)}catch(e){console.error("[vela-bridge]",e)}/*%s*/\n' "$VELA_BRIDGE_MARKER" >> "$target"
    fi
    n=$(grep -oF "$VELA_BRIDGE_MARKER" "$target" | wc -l | tr -d ' ')
    [ "$n" = "1" ] || { echo "  [X] Vela bridge loader count=$n (expected 1)" >&2; exit 1; }
    node --check "$target" || { echo "  [X] $(basename "$target") does not parse after the bridge loader" >&2; exit 1; }
    for f in $VELA_BRIDGE_FILES install-paths.js; do node --check "$build_dir/vela-bridge/$f" || exit 1; done
    echo "  [+] Vela bridge loader in $(basename "$target")"
}

# verify_vela_bridge <repacked app.asar>
verify_vela_bridge() {
    [ "$VELA_BRIDGE" = "0" ] && return 0
    LC_ALL=C grep -aq "$VELA_BRIDGE_MARKER" "$1" || { echo "  [X] Vela bridge loader missing from repacked asar" >&2; exit 1; }
    echo "  [+] Vela bridge present in repacked asar"
}
