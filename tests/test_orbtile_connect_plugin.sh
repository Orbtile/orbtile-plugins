#!/usr/bin/env bash
# Comprehensive TDD tests for the full connect plugins (claude/orbtile and codex/orbtile)
# and shared/orbtile-connect.{sh,ps1,cmd}.
# Runs hermetically in temp folders only; never reads real user settings.
# Usage: bash tests/test_orbtile_connect_plugin.sh

set -u
here=$(cd "$(dirname "$0")/.." && pwd)
script="$here/shared/orbtile-connect.sh"
cmd_wrapper="$here/shared/orbtile-connect.cmd"

pass=0
fails=0
ok() { pass=$((pass + 1)); }
bad() { fails=$((fails + 1)); echo "FAIL $*"; }

tmp=$(mktemp -d)
server_pid=""
tcp_pid=""
cleanup() {
    [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null || true
    [ -n "$tcp_pid" ] && kill "$tcp_pid" 2>/dev/null || true
    rm -rf "$tmp"
}
trap cleanup EXIT

# --- Start a local Python HTTP-over-Unix-domain-socket test server ---
sock="$tmp/hooks.sock"
log_unix="$tmp/unix-requests.jsonl"
token="tok_test_0123456789abcdef"

python3 - "$sock" "$log_unix" "$token" <<'PY' &
import http.server, json, os, socketserver, sys

sock_path, log_path, expected_token = sys.argv[1], sys.argv[2], sys.argv[3]
if os.path.exists(sock_path):
    os.unlink(sock_path)

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode("utf-8", errors="replace")
        parts = self.path.split("/")
        # /h/<token>/<Event> or /h/<token>/<agent>/<Event>
        if len(parts) in (4, 5) and parts[1] == "h" and parts[2] == expected_token:
            with open(log_path, "a", encoding="utf-8") as f:
                f.write(json.dumps({"path": self.path, "body": body}) + "\n")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")
        else:
            self.send_response(404)
            self.end_headers()

class UnixHTTPServer(socketserver.UnixStreamServer):
    allow_reuse_address = True

srv = UnixHTTPServer(sock_path, Handler)
srv.serve_forever()
PY
server_pid=$!

for _ in $(seq 1 50); do
    [ -S "$sock" ] && break
    sleep 0.05
done
[ -S "$sock" ] && ok || bad "unix socket test server did not start"

read_req_count() {
    [ -f "$1" ] && wc -l < "$1" | tr -d ' ' || echo 0
}

# --- 1. Mac Unix-socket forwarding (v1 transport=unix format) ---
ep_v1="$tmp/ep-v1.json"
printf '{"v":1,"transport":"unix","path":"%s","token":"%s"}\n' "$sock" "$token" > "$ep_v1"
chmod 600 "$ep_v1"

home1="$tmp/home1"
mkdir -p "$home1/.claude" "$home1/.codex"
printf '{"session_id":"s1","tool_name":"Bash"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CLAUDE_CONFIG_DIR="$home1/.claude" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_v1" \
    sh "$script" claude PostToolUse
rc=$?
[ "$rc" -eq 0 ] && ok || bad "mac-claude-post exit $rc"

if python3 - "$log_unix" "$token" <<'PY'
import json, sys
lines = [json.loads(l) for l in open(sys.argv[1])]
assert len(lines) == 1, lines
assert lines[0]["path"] == f"/h/{sys.argv[2]}/PostToolUse", lines[0]
body = json.loads(lines[0]["body"])
assert body["session_id"] == "s1" and body["tool_name"] == "Bash", body
PY
then ok; else bad "mac-claude-post payload mismatch"; fi

# --- 2. Mac Unix-socket forwarding (contract socket key format) + Codex via .cmd wrapper ---
ep_contract="$tmp/ep-contract.json"
printf '{"socket":"%s","token":"%s","hooksDir":"/Users/example/Library/Application Support/Orbtile"}\n' "$sock" "$token" > "$ep_contract"
chmod 600 "$ep_contract"

printf '{"session_id":"cx1"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CODEX_HOME="$home1/.codex" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_contract" \
    sh -c '"$0" codex Stop' "$here/codex/orbtile/skills/orbtile-connect/scripts/orbtile-connect.cmd"
rc=$?
[ "$rc" -eq 0 ] && ok || bad "mac-codex-cmd-wrapper exit $rc"

if python3 - "$log_unix" "$token" <<'PY'
import json, sys
lines = [json.loads(l) for l in open(sys.argv[1])]
assert len(lines) == 2, lines
assert lines[1]["path"] == f"/h/{sys.argv[2]}/codex/Stop", lines[1]
body = json.loads(lines[1]["body"])
assert body["session_id"] == "cx1", body
PY
then ok; else bad "mac-codex-cmd-wrapper payload mismatch"; fi

# --- 2b. Codex hooks.json command works when PLUGIN_ROOT contains spaces (FINDING-2) ---
spaced_root="$tmp/plugin dir with spaces"
mkdir -p "$spaced_root/skills/orbtile-connect/scripts"
cp "$here/codex/orbtile/skills/orbtile-connect/scripts/orbtile-connect.cmd" "$spaced_root/skills/orbtile-connect/scripts/"
cp "$here/codex/orbtile/skills/orbtile-connect/scripts/orbtile-connect.sh" "$spaced_root/skills/orbtile-connect/scripts/"
chmod +x "$spaced_root/skills/orbtile-connect/scripts/orbtile-connect.cmd" "$spaced_root/skills/orbtile-connect/scripts/orbtile-connect.sh"
codex_stop_cmd=$(python3 - "$here/codex/orbtile/hooks/hooks.json" <<'PY'
import json, sys
h = json.load(open(sys.argv[1]))["hooks"]
print(h["Stop"][0]["hooks"][0]["command"])
PY
)
before=$(read_req_count "$log_unix")
printf '{"session_id":"cx-space"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CODEX_HOME="$home1/.codex" \
    PLUGIN_ROOT="$spaced_root" ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_contract" \
    sh -c "$codex_stop_cmd"
rc=$?
[ "$rc" -eq 0 ] && [ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "codex-hooks-spaces failed (rc=$rc cmd=$codex_stop_cmd)"

# --- 3. Default macOS Library/Application Support/Orbtile & Orbtile Sandbox discovery ---
home_mac="$tmp/home-mac"
mkdir -p "$home_mac/Library/Application Support/Orbtile/run" "$home_mac/.claude"
printf '{"v":1,"transport":"unix","path":"%s","token":"%s"}\n' "$sock" "$token" > "$home_mac/Library/Application Support/Orbtile/run/hook-endpoint.json"
chmod 600 "$home_mac/Library/Application Support/Orbtile/run/hook-endpoint.json"

before=$(read_req_count "$log_unix")
printf '{"session_id":"mac-default"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home_mac" CLAUDE_CONFIG_DIR="$home_mac/.claude" \
    ORBTILE_CONNECT_OS=Darwin sh "$script" claude SessionStart
rc=$?
[ "$rc" -eq 0 ] && ok || bad "mac-default-path exit $rc"
[ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "mac-default-path expected +1 request"

# macOS Orbtile Sandbox support-dir discovery (FINDING-8)
home_sandbox="$tmp/home-mac-sandbox"
mkdir -p "$home_sandbox/Library/Application Support/Orbtile Sandbox/run" "$home_sandbox/.claude"
printf '{"v":1,"transport":"unix","path":"%s","token":"%s"}\n' "$sock" "$token" > "$home_sandbox/Library/Application Support/Orbtile Sandbox/run/hook-endpoint.json"
chmod 600 "$home_sandbox/Library/Application Support/Orbtile Sandbox/run/hook-endpoint.json"
before=$(read_req_count "$log_unix")
printf '{"session_id":"mac-sandbox"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home_sandbox" CLAUDE_CONFIG_DIR="$home_sandbox/.claude" \
    ORBTILE_CONNECT_OS=Darwin sh "$script" claude SessionStart
rc=$?
[ "$rc" -eq 0 ] && [ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "mac-sandbox-path failed"

# --- 4. Self-test mode: --test-event (default onboarding_test & explicit plugin_test, Claude & Codex) ---
before=$(read_req_count "$log_unix")
out=$(env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CLAUDE_CONFIG_DIR="$home1/.claude" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_v1" \
    sh "$script" claude --test-event)
rc=$?
[ "$rc" -eq 0 ] && ok || bad "claude-test-event exit $rc: $out"
case "$out" in *"OK (200)"*"OrbtilePing"*"claude-code"*"onboarding_test"*) ok ;; *) bad "claude-test-event output: $out" ;; esac

out=$(env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CLAUDE_CONFIG_DIR="$home1/.claude" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_v1" \
    sh "$script" --test-event --source plugin_test)
rc=$?
[ "$rc" -eq 0 ] && ok || bad "shorthand-test-event exit $rc: $out"

out=$(env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CODEX_HOME="$home1/.codex" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_v1" \
    sh "$script" codex --test-event --source plugin_test)
rc=$?
[ "$rc" -eq 0 ] && ok || bad "codex-test-event exit $rc: $out"

if python3 - "$log_unix" "$token" "$before" <<'PY'
import json, sys
lines = [json.loads(l) for l in open(sys.argv[1])]
idx = int(sys.argv[3])
assert len(lines) == idx + 3, (len(lines), idx)
b0 = json.loads(lines[idx]["body"])
assert lines[idx]["path"] == f"/h/{sys.argv[2]}/OrbtilePing"
assert b0 == {"hook_event_name": "OrbtilePing", "orbtile_agent": "claude-code", "source": "onboarding_test"}, b0
b1 = json.loads(lines[idx + 1]["body"])
assert lines[idx + 1]["path"] == f"/h/{sys.argv[2]}/OrbtilePing"
assert b1 == {"hook_event_name": "OrbtilePing", "orbtile_agent": "claude-code", "source": "plugin_test"}, b1
b2 = json.loads(lines[idx + 2]["body"])
assert lines[idx + 2]["path"] == f"/h/{sys.argv[2]}/codex/OrbtilePing"
assert b2 == {"hook_event_name": "OrbtilePing", "orbtile_agent": "codex", "source": "plugin_test"}, b2
PY
then ok; else bad "test-event payloads mismatch"; fi

# --- 5. Security checks on hook-endpoint.json (0644 rejected, symlink rejected, bad token/event rejected) ---
before=$(read_req_count "$log_unix")

ep_world="$tmp/ep-world.json"
cp "$ep_v1" "$ep_world"
chmod 644 "$ep_world"
printf '{}' | env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CLAUDE_CONFIG_DIR="$home1/.claude" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_world" \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && ok || bad "world-readable ep must exit 0 in hook mode"
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "world-readable ep was NOT rejected"

out=$(env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CLAUDE_CONFIG_DIR="$home1/.claude" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_world" \
    sh "$script" claude --test-event)
[ "$?" -ne 0 ] && ok || bad "world-readable ep --test-event should fail"

ep_link="$tmp/ep-link.json"
ln -s "$ep_v1" "$ep_link"
printf '{}' | env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CLAUDE_CONFIG_DIR="$home1/.claude" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_link" \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && ok || bad "symlink ep must exit 0"
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "symlink ep was NOT rejected"

ep_badtok="$tmp/ep-badtok.json"
printf '{"v":1,"transport":"unix","path":"%s","token":"../evil"}\n' "$sock" > "$ep_badtok"
chmod 600 "$ep_badtok"
printf '{}' | env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CLAUDE_CONFIG_DIR="$home1/.claude" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_badtok" \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && ok || bad "bad-token ep must exit 0"
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "bad-token ep was NOT rejected"

printf '{}' | env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CLAUDE_CONFIG_DIR="$home1/.claude" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_v1" \
    sh "$script" claude "../BadEvent"
[ "$?" -eq 0 ] && ok || bad "bad-event must exit 0"
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "bad-event was NOT rejected"

# --- 6. Desktop deduplication & cross-agent isolation ---
run_dedup_claude() {
    name="$1"; cfg="$2"; shift 2
    d="$tmp/dedup-c-$name"
    mkdir -p "$d/cfg"
    printf '%s\n' "$cfg" > "$d/cfg/settings.json"
    printf '{"session_id":"%s"}' "$name" | \
        env -i PATH="$PATH" TMPDIR="$tmp" HOME="$d" CLAUDE_CONFIG_DIR="$d/cfg" \
        ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_v1" "$@" \
        sh "$script" claude PreToolUse
}

before=$(read_req_count "$log_unix")
run_dedup_claude desktop-on '{"enabledPlugins":{"orbtile@orbtile":true}}'
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "dedup failed for orbtile@orbtile:true"

run_dedup_claude enterprise-on '{"enabledPlugins":{"orbtile-enterprise@orbtile-enterprise":true}}'
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "dedup failed for orbtile-enterprise"

run_dedup_claude sandbox-on '{"enabledPlugins":{"orbtile-sandbox@orbtile-sandbox":true}}'
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "dedup failed for orbtile-sandbox"

run_dedup_claude win-hook '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"Orbtile.HookHelper.exe --orbtile-claude-hook"}]}]}}'
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "dedup failed for --orbtile-claude-hook"

run_dedup_claude desktop-mkt '{"extraKnownMarketplaces":{"orbtile":{"source":{"source":"directory","path":"/Users/example/Library/Application Support/Orbtile/claude-plugin"}}}}'
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "dedup failed for desktop claude-plugin marketplace"

# Cross-agent isolation: Claude plugin under Codex or ZCode stays silent
run_dedup_claude under-codex '{}' PLUGIN_ROOT=/tmp/codex-plug
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "claude-under-codex not silenced"
run_dedup_claude under-zcode '{}' ZCODE_PLUGIN_ROOT=/tmp/zcode-plug
[ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "claude-under-zcode not silenced"

# Must NOT dedup when only orbtile@orbtile-public is enabled
run_dedup_claude public-only '{"enabledPlugins":{"orbtile@orbtile-public":true}}'
[ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "public-only should NOT dedup"

# Must NOT dedup when desktop orbtile@orbtile, enterprise, or sandbox is explicitly false (FINDING-5)
before=$(read_req_count "$log_unix")
run_dedup_claude desktop-off '{"enabledPlugins":{"orbtile@orbtile":false},"extraKnownMarketplaces":{"orbtile":{"source":{"source":"directory","path":"/Users/example/Library/Application Support/Orbtile/claude-plugin"}}}}'
[ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "desktop-off should NOT dedup"

before=$(read_req_count "$log_unix")
run_dedup_claude enterprise-off '{"enabledPlugins":{"orbtile-enterprise@orbtile-enterprise":false},"extraKnownMarketplaces":{"orbtile-enterprise":{"source":{"source":"directory","path":"/Users/example/Library/Application Support/Orbtile Enterprise/claude-plugin"}}}}'
[ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "enterprise-off should NOT dedup"

before=$(read_req_count "$log_unix")
run_dedup_claude sandbox-off '{"enabledPlugins":{"orbtile-sandbox@orbtile-sandbox":false},"extraKnownMarketplaces":{"orbtile-sandbox":{"source":{"source":"directory","path":"/Users/example/Library/Application Support/Orbtile Sandbox/claude-plugin"}}}}'
[ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "sandbox-off should NOT dedup"

# ORBTILE_FORCE_PLUGIN=1 bypasses dedup for testing
before=$(read_req_count "$log_unix")
run_dedup_claude force-mode '{"enabledPlugins":{"orbtile@orbtile":true}}' ORBTILE_FORCE_PLUGIN=1
[ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "ORBTILE_FORCE_PLUGIN=1 did not bypass dedup"

# Codex dedup
run_dedup_codex() {
    name="$1"; cfg="$2"; ev="${3:-Stop}"
    if [ "$#" -ge 3 ]; then shift 3; else shift "$#"; fi
    d="$tmp/dedup-x-$name"
    mkdir -p "$d/codex"
    printf '%s\n' "$cfg" > "$d/codex/hooks.json"
    printf '{"session_id":"%s"}' "$name" | \
        env -i PATH="$PATH" TMPDIR="$tmp" HOME="$d" CODEX_HOME="$d/codex" \
        ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_v1" "$@" \
        sh "$script" codex "$ev"
}

before=$(read_req_count "$log_unix")
run_dedup_codex mac-desktop '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"/Users/example/Library/Application Support/Orbtile/bin/orbtile-codex-hook Stop"}]}]}}'
[ "$?" -eq 0 ] && [ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "codex dedup failed for orbtile-codex-hook"

run_dedup_codex win-desktop '{"hooks":{"Stop":[{"hooks":[{"type":"process","command":"Orbtile.HookHelper.exe","args":["--orbtile-agent","codex","--event","Stop"]}]}]}}'
[ "$?" -eq 0 ] && [ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "codex dedup failed for --orbtile-agent codex"

run_dedup_codex perm-req '{}' PermissionRequest
[ "$?" -eq 0 ] && [ "$(read_req_count "$log_unix")" -eq "$before" ] && ok || bad "codex PermissionRequest must never forward"

run_dedup_codex clean '{}' Stop
[ "$?" -eq 0 ] && [ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "codex clean should forward"

# Codex ORBTILE_FORCE_PLUGIN=1 bypasses desktop dedup
before=$(read_req_count "$log_unix")
run_dedup_codex mac-force '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"/Users/example/Library/Application Support/Orbtile/bin/orbtile-codex-hook Stop"}]}]}}' Stop ORBTILE_FORCE_PLUGIN=1
[ "$?" -eq 0 ] && [ "$(read_req_count "$log_unix")" -eq $((before + 1)) ] && ok || bad "codex ORBTILE_FORCE_PLUGIN=1 failed"

# --- 7. Windows Git-Bash endpoint discovery, CRLF ping, Store alias reparse & cygpath fallback ---
win_dir="$tmp/win-gb"
mkdir -p "$win_dir/local/Orbtile" "$win_dir/local/Microsoft/WindowsApps" "$win_dir/cfg" "$win_dir/real-msix"
printf '{"Pipe":"orbtile-hooks-test","Secret":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"}\n' > "$win_dir/local/Orbtile/endpoint.json"
win_log="$win_dir/helper.log"
# Mock Windows HookHelper returning CRLF "200\r\n" (FINDING-1) behind a Store AppExecLink symlink (FINDING-3)
cat > "$win_dir/real-msix/orbtile-hook-target.exe" <<EOF
#!/bin/sh
body=\$(cat)
printf '%s|%s\n' "\$*" "\$body" >> "$win_log"
case "\$*" in *--orbtile-ping*) printf '200\r\n' ;; esac
exit 0
EOF
chmod +x "$win_dir/real-msix/orbtile-hook-target.exe"
ln -s "$win_dir/real-msix/orbtile-hook-target.exe" "$win_dir/local/Microsoft/WindowsApps/orbtile-hook.exe"

printf '{"session_id":"win1"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$win_dir" CLAUDE_CONFIG_DIR="$win_dir/cfg" \
    LOCALAPPDATA="$win_dir/local" ORBTILE_CONNECT_OS=MINGW64_NT-10.0-26100 \
    sh "$script" claude PreToolUse
[ "$?" -eq 0 ] && ok || bad "win-gitbash hook exit nonzero"
grep -q -- '--orbtile-agent claude --event PreToolUse|{"session_id":"win1"}' "$win_log" && ok || bad "win-gitbash Store alias helper log mismatch: $(cat "$win_log" 2>/dev/null)"

out=$(env -i PATH="$PATH" TMPDIR="$tmp" HOME="$win_dir" CLAUDE_CONFIG_DIR="$win_dir/cfg" \
    LOCALAPPDATA="$win_dir/local" ORBTILE_CONNECT_OS=MINGW64_NT-10.0-26100 \
    sh "$script" claude --test-event --source plugin_test)
[ "$?" -eq 0 ] && ok || bad "win-gitbash CRLF --test-event exit nonzero: $out"
case "$out" in *"OK (200)"*"plugin_test"*) ok ;; *) bad "win-gitbash CRLF --test-event output: $out" ;; esac

# Endpoint "helper" path pointing to Microsoft/WindowsApps alias (FINDING-3)
win_ep_helper="$tmp/win-ep-helper"
mkdir -p "$win_ep_helper/local/Orbtile" "$win_ep_helper/local/Microsoft/WindowsApps" "$win_ep_helper/cfg"
ln -s "$win_dir/real-msix/orbtile-hook-target.exe" "$win_ep_helper/local/Microsoft/WindowsApps/custom-orbtile-alias.exe"
printf '{"Pipe":"orbtile-hooks-test","Secret":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff","helper":"%s/Microsoft/WindowsApps/custom-orbtile-alias.exe"}\n' "$win_ep_helper/local" > "$win_ep_helper/local/Orbtile/hook-endpoint.json"
rm -f "$win_log"
printf '{"session_id":"win-ep-alias"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$win_ep_helper" CLAUDE_CONFIG_DIR="$win_ep_helper/cfg" \
    LOCALAPPDATA="$win_ep_helper/local" ORBTILE_CONNECT_OS=MINGW64_NT-10.0-26100 \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && grep -q -- '--orbtile-agent claude --event Stop|{"session_id":"win-ep-alias"}' "$win_log" && ok || bad "win-gitbash endpoint helper alias failed"

# Symlink helper OUTSIDE Microsoft/WindowsApps must still be rejected (FINDING-3)
win_bad_link="$tmp/win-bad-link"
mkdir -p "$win_bad_link/local/Orbtile" "$win_bad_link/cfg"
printf '{"Pipe":"orbtile-hooks-test","Secret":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"}\n' > "$win_bad_link/local/Orbtile/endpoint.json"
ln -s "$win_dir/real-msix/orbtile-hook-target.exe" "$win_bad_link/local/Orbtile/Orbtile.HookHelper.exe"
rm -f "$win_log"
printf '{"session_id":"win-reject-link"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$win_bad_link" CLAUDE_CONFIG_DIR="$win_bad_link/cfg" \
    LOCALAPPDATA="$win_bad_link/local" ORBTILE_CONNECT_OS=MINGW64_NT-10.0-26100 \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && [ ! -f "$win_log" ] && ok || bad "symlink helper outside WindowsApps was NOT rejected"

# Symlink endpoint.json must still be rejected (FINDING-3)
win_ep_link="$tmp/win-ep-link"
mkdir -p "$win_ep_link/local/Orbtile" "$win_ep_link/local/Microsoft/WindowsApps" "$win_ep_link/cfg"
ln -s "$win_dir/local/Orbtile/endpoint.json" "$win_ep_link/local/Orbtile/endpoint.json"
ln -s "$win_dir/real-msix/orbtile-hook-target.exe" "$win_ep_link/local/Microsoft/WindowsApps/orbtile-hook.exe"
rm -f "$win_log"
printf '{"session_id":"win-reject-ep-link"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$win_ep_link" CLAUDE_CONFIG_DIR="$win_ep_link/cfg" \
    LOCALAPPDATA="$win_ep_link/local" ORBTILE_CONNECT_OS=MINGW64_NT-10.0-26100 \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && [ ! -f "$win_log" ] && ok || bad "symlink endpoint.json was NOT rejected"

# Git Bash PowerShell fallback uses cygpath -w and sets ORBTILE_FORCE_PLUGIN=1 (FINDING-4)
gb_ps_dir="$tmp/gb-ps"
mkdir -p "$gb_ps_dir/local/Orbtile" "$gb_ps_dir/cfg" "$gb_ps_dir/bin"
printf '{"Pipe":"orbtile-hooks-test","Secret":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"}\n' > "$gb_ps_dir/local/Orbtile/endpoint.json"
gb_ps_log="$gb_ps_dir/ps.log"
cat > "$gb_ps_dir/bin/cygpath" <<'EOF'
#!/bin/sh
if [ "$1" = "-w" ]; then
    printf 'C:\\WINPATH\\%s\n' "$(basename "$2")"
else
    printf '%s\n' "$2"
fi
EOF
cat > "$gb_ps_dir/bin/powershell.exe" <<EOF
#!/bin/sh
body=\$(cat)
printf 'FORCE=%s|ARGS=%s|BODY=%s\n' "\${ORBTILE_FORCE_PLUGIN:-}" "\$*" "\$body" >> "$gb_ps_log"
exit 0
EOF
chmod +x "$gb_ps_dir/bin/cygpath" "$gb_ps_dir/bin/powershell.exe"
printf '{"session_id":"gb-ps1"}' | \
    env -i PATH="$gb_ps_dir/bin:$PATH" TMPDIR="$tmp" HOME="$gb_ps_dir" CLAUDE_CONFIG_DIR="$gb_ps_dir/cfg" \
    LOCALAPPDATA="$gb_ps_dir/local" ORBTILE_CONNECT_OS=MINGW64_NT-10.0-26100 \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && grep -q -- 'FORCE=1|ARGS=-NoProfile -ExecutionPolicy Bypass -File C:\\WINPATH\\orbtile-connect.ps1 claude Stop|BODY={"session_id":"gb-ps1"}' "$gb_ps_log" && ok || bad "gitbash ps1 fallback mismatch: $(cat "$gb_ps_log" 2>/dev/null)"

# Windows Git-Bash when Orbtile is NOT running (no endpoint.json): quiet exit 0, helper NOT called
rm -f "$win_dir/local/Orbtile/endpoint.json" "$win_log"
printf '{"session_id":"win-closed"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$win_dir" CLAUDE_CONFIG_DIR="$win_dir/cfg" \
    LOCALAPPDATA="$win_dir/local" ORBTILE_CONNECT_OS=MINGW64_NT-10.0-26100 \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && ok || bad "win-gitbash-closed exit nonzero"
[ ! -f "$win_log" ] && ok || bad "win-gitbash-closed should not invoke helper"

# --- 8. WSL2 interop discovery via injected /proc/version, Enterprise scan, & PowerShell fallback ---
wsl_dir="$tmp/wsl"
mkdir -p "$wsl_dir/mnt/c/Users/example/AppData/Local/Orbtile" "$wsl_dir/mnt/c/Program Files/Orbtile" "$wsl_dir/home/.claude" "$wsl_dir/home/.codex"
printf '{"Pipe":"orbtile-hooks-wsl","Secret":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"}\n' > "$wsl_dir/mnt/c/Users/example/AppData/Local/Orbtile/hook-endpoint.json"
wsl_log="$wsl_dir/wsl-helper.log"
cat > "$wsl_dir/mnt/c/Program Files/Orbtile/Orbtile.HookHelper.exe" <<EOF
#!/bin/sh
body=\$(cat)
printf '%s|%s\n' "\$*" "\$body" >> "$wsl_log"
case "\$*" in *--orbtile-ping*) printf '200\r\n' ;; esac
exit 0
EOF
chmod +x "$wsl_dir/mnt/c/Program Files/Orbtile/Orbtile.HookHelper.exe"

printf '{"session_id":"wsl-c1"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$wsl_dir/home" USER=example CLAUDE_CONFIG_DIR="$wsl_dir/home/.claude" \
    ORBTILE_CONNECT_OS=Linux ORBTILE_WSL_PROC_VERSION="Linux version 5.15.153.1-microsoft-standard-WSL2" \
    ORBTILE_WSL_MNT_C="$wsl_dir/mnt/c" \
    sh "$script" claude PostToolUse
[ "$?" -eq 0 ] && ok || bad "wsl-claude exit nonzero"
grep -q -- '--orbtile-agent claude --event PostToolUse|{"session_id":"wsl-c1"}' "$wsl_log" && ok || bad "wsl-claude log mismatch"

printf '{"session_id":"wsl-x1"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$wsl_dir/home" USER=otheruser CODEX_HOME="$wsl_dir/home/.codex" \
    ORBTILE_CONNECT_OS=Linux ORBTILE_WSL_PROC_VERSION="Linux version 6.6.36.3-WSL2" \
    ORBTILE_WSL_MNT_C="$wsl_dir/mnt/c" \
    sh "$script" codex Stop
[ "$?" -eq 0 ] && ok || bad "wsl-codex exit nonzero"
grep -q -- '--orbtile-agent codex --event Stop|{"session_id":"wsl-x1"}' "$wsl_log" && ok || bad "wsl-codex log mismatch"

# WSL2 --test-event with regular helper printing CRLF "200\r\n" (FINDING-1)
out=$(env -i PATH="$PATH" TMPDIR="$tmp" HOME="$wsl_dir/home" USER=example CLAUDE_CONFIG_DIR="$wsl_dir/home/.claude" \
    ORBTILE_CONNECT_OS=Linux ORBTILE_WSL_PROC_VERSION="Linux version 5.15.153.1-microsoft-standard-WSL2" \
    ORBTILE_WSL_MNT_C="$wsl_dir/mnt/c" \
    sh "$script" claude --test-event --source onboarding_test)
[ "$?" -eq 0 ] && ok || bad "wsl-claude CRLF --test-event exit nonzero: $out"
case "$out" in *"OK (200)"*"onboarding_test"*) ok ;; *) bad "wsl-claude CRLF --test-event output: $out" ;; esac

# WSL2 cmd.exe + wslpath fallback uses run_bounded (FINDING-6)
wsl_cmd_fb="$tmp/wsl-cmd-fb"
mkdir -p "$wsl_cmd_fb/custom-la/Orbtile" "$wsl_cmd_fb/bin" "$wsl_cmd_fb/home/.claude" "$wsl_cmd_fb/mnt/c/Program Files/Orbtile"
printf '{"Pipe":"orbtile-hooks-cmdfb","Secret":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"}\n' > "$wsl_cmd_fb/custom-la/Orbtile/endpoint.json"
wsl_cmd_log="$wsl_cmd_fb/cmd-fb.log"
cat > "$wsl_cmd_fb/mnt/c/Program Files/Orbtile/Orbtile.HookHelper.exe" <<EOF
#!/bin/sh
body=\$(cat)
printf '%s|%s\n' "\$*" "\$body" >> "$wsl_cmd_log"
exit 0
EOF
cat > "$wsl_cmd_fb/bin/cmd.exe" <<'EOF'
#!/bin/sh
printf 'C:\\CustomLocalAppData\r\n'
EOF
cat > "$wsl_cmd_fb/bin/wslpath" <<EOF
#!/bin/sh
printf '%s\n' "$wsl_cmd_fb/custom-la"
EOF
chmod +x "$wsl_cmd_fb/mnt/c/Program Files/Orbtile/Orbtile.HookHelper.exe" "$wsl_cmd_fb/bin/cmd.exe" "$wsl_cmd_fb/bin/wslpath"
printf '{"session_id":"wsl-cmd-fallback"}' | \
    env -i PATH="$wsl_cmd_fb/bin:$PATH" TMPDIR="$tmp" HOME="$wsl_cmd_fb/home" USER=nobody CLAUDE_CONFIG_DIR="$wsl_cmd_fb/home/.claude" \
    ORBTILE_CONNECT_OS=Linux ORBTILE_WSL_PROC_VERSION="Linux version 5.15.153.1-microsoft-standard-WSL2" \
    ORBTILE_WSL_MNT_C="$wsl_cmd_fb/mnt/c" \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && grep -q -- '--orbtile-agent claude --event Stop|{"session_id":"wsl-cmd-fallback"}' "$wsl_cmd_log" && ok || bad "wsl cmd.exe fallback failed"

# WSL2 Orbtile Enterprise scan in both $USER fast path and Users/* scan loop (FINDING-6)
wsl_ent="$tmp/wsl-ent"
mkdir -p "$wsl_ent/mnt/c/Users/entuser/AppData/Local/Orbtile Enterprise" "$wsl_ent/mnt/c/Program Files/Orbtile" "$wsl_ent/home/.claude"
printf '{"Pipe":"orbtile-hooks-ent","Secret":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"}\n' > "$wsl_ent/mnt/c/Users/entuser/AppData/Local/Orbtile Enterprise/hook-endpoint.json"
wsl_ent_log="$wsl_ent/ent-helper.log"
cat > "$wsl_ent/mnt/c/Program Files/Orbtile/Orbtile.HookHelper.exe" <<EOF
#!/bin/sh
body=\$(cat)
printf '%s|%s\n' "\$*" "\$body" >> "$wsl_ent_log"
exit 0
EOF
chmod +x "$wsl_ent/mnt/c/Program Files/Orbtile/Orbtile.HookHelper.exe"

printf '{"session_id":"wsl-ent-fast"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$wsl_ent/home" USER=entuser CLAUDE_CONFIG_DIR="$wsl_ent/home/.claude" \
    ORBTILE_CONNECT_OS=Linux ORBTILE_WSL_PROC_VERSION="Linux version 5.15.153.1-microsoft-standard-WSL2" \
    ORBTILE_WSL_MNT_C="$wsl_ent/mnt/c" \
    sh "$script" claude SessionStart
[ "$?" -eq 0 ] && grep -q -- '--orbtile-agent claude --event SessionStart|{"session_id":"wsl-ent-fast"}' "$wsl_ent_log" && ok || bad "wsl-enterprise fast path failed"

printf '{"session_id":"wsl-ent-scan"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$wsl_ent/home" USER=differentuser CLAUDE_CONFIG_DIR="$wsl_ent/home/.claude" \
    ORBTILE_CONNECT_OS=Linux ORBTILE_WSL_PROC_VERSION="Linux version 5.15.153.1-microsoft-standard-WSL2" \
    ORBTILE_WSL_MNT_C="$wsl_ent/mnt/c" \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && grep -q -- '--orbtile-agent claude --event Stop|{"session_id":"wsl-ent-scan"}' "$wsl_ent_log" && ok || bad "wsl-enterprise scan loop failed"

# WSL2 PowerShell fallback propagates ORBTILE_FORCE_PLUGIN=1 via WSLENV even when Windows host has desktop hooks (FINDING-4)
wsl_ps="$tmp/wsl-ps"
mkdir -p "$wsl_ps/mnt/c/Users/example/AppData/Local/Orbtile" "$wsl_ps/mnt/c/Users/example/.claude" "$wsl_ps/home/.claude" "$wsl_ps/bin"
printf '{"Pipe":"orbtile-hooks-wslps","Secret":"00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"}\n' > "$wsl_ps/mnt/c/Users/example/AppData/Local/Orbtile/hook-endpoint.json"
printf '{"enabledPlugins":{"orbtile@orbtile":true}}\n' > "$wsl_ps/mnt/c/Users/example/.claude/settings.json"
wsl_ps_log="$wsl_ps/ps-fallback.log"
cat > "$wsl_ps/bin/wslpath" <<'EOF'
#!/bin/sh
printf '\\\\wsl.localhost\\Ubuntu%s\n' "$2"
EOF
cat > "$wsl_ps/bin/powershell.exe" <<EOF
#!/bin/sh
body=\$(cat)
# Simulate Windows host dedup: only deliver if ORBTILE_FORCE_PLUGIN=1 was propagated via WSLENV!
case ":\${WSLENV:-}:" in
    *:ORBTILE_FORCE_PLUGIN:*|*:ORBTILE_FORCE_PLUGIN/*:*)
        if [ "\${ORBTILE_FORCE_PLUGIN:-0}" = "1" ]; then
            printf 'DELIVERED|WSLENV=%s|ARGS=%s|BODY=%s\n' "\$WSLENV" "\$*" "\$body" >> "$wsl_ps_log"
        fi
        ;;
esac
exit 0
EOF
chmod +x "$wsl_ps/bin/wslpath" "$wsl_ps/bin/powershell.exe"

printf '{"session_id":"wsl-ps-fallback"}' | \
    env -i PATH="$wsl_ps/bin:$PATH" TMPDIR="$tmp" HOME="$wsl_ps/home" USER=example CLAUDE_CONFIG_DIR="$wsl_ps/home/.claude" \
    WSLENV="EXISTING_VAR/u" \
    ORBTILE_CONNECT_OS=Linux ORBTILE_WSL_PROC_VERSION="Linux version 5.15.153.1-microsoft-standard-WSL2" \
    ORBTILE_WSL_MNT_C="$wsl_ps/mnt/c" \
    sh "$script" claude PostToolUse
[ "$?" -eq 0 ] && grep -q -- 'DELIVERED|WSLENV=EXISTING_VAR/u:ORBTILE_FORCE_PLUGIN|' "$wsl_ps_log" && grep -q -- 'BODY={"session_id":"wsl-ps-fallback"}' "$wsl_ps_log" && ok || bad "wsl-ps fallback did not propagate ORBTILE_FORCE_PLUGIN via WSLENV: $(cat "$wsl_ps_log" 2>/dev/null)"

# WSL2 quiet exit 0 when Orbtile is not running on Windows host
rm -f "$wsl_dir/mnt/c/Users/example/AppData/Local/Orbtile/hook-endpoint.json" "$wsl_log"
printf '{"session_id":"wsl-closed"}' | \
    env -i PATH="$PATH" TMPDIR="$tmp" HOME="$wsl_dir/home" USER=example CLAUDE_CONFIG_DIR="$wsl_dir/home/.claude" \
    ORBTILE_CONNECT_OS=Linux ORBTILE_WSL_PROC_VERSION="Linux version 5.15.153.1-microsoft-standard-WSL2" \
    ORBTILE_WSL_MNT_C="$wsl_dir/mnt/c" \
    sh "$script" claude Stop
[ "$?" -eq 0 ] && ok || bad "wsl-closed exit nonzero"
[ ! -f "$wsl_log" ] && ok || bad "wsl-closed should not invoke helper"

# --- 9. Quiet exit 0 when Orbtile is not running (Mac & plain Linux) ---
empty_home="$tmp/empty-home"
mkdir -p "$empty_home/.claude" "$empty_home/.codex"
out=$(printf '{}' | env -i PATH="$PATH" TMPDIR="$tmp" HOME="$empty_home" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
    ORBTILE_CONNECT_OS=Darwin sh "$script" claude Stop)
[ "$?" -eq 0 ] && [ -z "$out" ] && ok || bad "mac-not-running expected quiet exit 0, got: $out"

out=$(printf '{}' | env -i PATH="$PATH" TMPDIR="$tmp" HOME="$empty_home" CLAUDE_CONFIG_DIR="$empty_home/.claude" \
    ORBTILE_CONNECT_OS=Linux ORBTILE_WSL_PROC_VERSION="Linux version 6.8.0-generic" sh "$script" claude Stop)
[ "$?" -eq 0 ] && [ -z "$out" ] && ok || bad "linux-not-running expected quiet exit 0, got: $out"

# --- 10. Status output never leaks tokens ---
st=$(env -i PATH="$PATH" TMPDIR="$tmp" HOME="$home1" CLAUDE_CONFIG_DIR="$home1/.claude" \
    ORBTILE_CONNECT_OS=Darwin ORBTILE_HOOK_ENDPOINT_FILE="$ep_v1" \
    sh "$script" claude status)
case "$st" in *"$token"*) bad "status leaked token!" ;; *"Running endpoint: found"*) ok ;; *) bad "status unexpected: $st" ;; esac

# --- 11. Manifests, hooks coverage, copy byte-identity, docs, zero em-dashes ---
if python3 - "$here" <<'PY'
import json, os, sys
root = sys.argv[1]

# .claude-plugin/marketplace.json
cm = json.load(open(os.path.join(root, ".claude-plugin/marketplace.json")))
assert cm["name"] == "orbtile-public"
cnames = [p["name"] for p in cm["plugins"]]
assert "orbtile" in cnames and "orbtile-start" in cnames, cnames
cp = next(p for p in cm["plugins"] if p["name"] == "orbtile")
assert cp["source"] == "./claude/orbtile"

# claude/orbtile/.claude-plugin/plugin.json
cplug = json.load(open(os.path.join(root, "claude/orbtile/.claude-plugin/plugin.json")))
assert cplug["name"] == "orbtile" and cplug["version"] == "1.0.0"
assert cplug["author"]["name"] == "Orbtile Team"

# claude/orbtile/hooks/hooks.json
chooks = json.load(open(os.path.join(root, "claude/orbtile/hooks/hooks.json")))["hooks"]
required_claude = [
    "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse",
    "PostToolUseFailure", "PermissionRequest", "Notification",
    "SubagentStart", "SubagentStop", "Stop", "SessionEnd",
]
for ev in required_claude:
    assert ev in chooks, f"missing Claude hook {ev}"
    cmd = chooks[ev][0]["hooks"][0]["command"]
    assert "orbtile-connect.sh" in cmd and ev in cmd, cmd

# .agents/plugins/marketplace.json
am = json.load(open(os.path.join(root, ".agents/plugins/marketplace.json")))
assert am["name"] == "orbtile-public"
anames = [p["name"] for p in am["plugins"]]
assert "orbtile" in anames and "orbtile-start" in anames, anames
ap = next(p for p in am["plugins"] if p["name"] == "orbtile")
assert ap["source"]["path"] == "./codex/orbtile"

# codex/orbtile/.codex-plugin/plugin.json
xplug = json.load(open(os.path.join(root, "codex/orbtile/.codex-plugin/plugin.json")))
assert xplug["name"] == "orbtile" and xplug["version"] == "1.0.0"
assert xplug["interface"]["displayName"] == "Orbtile"

# codex/orbtile/hooks/hooks.json (all 11 hooks quote ${PLUGIN_ROOT} - FINDING-2)
xhooks = json.load(open(os.path.join(root, "codex/orbtile/hooks/hooks.json")))["hooks"]
expected_codex = [
    "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse",
    "PreCompact", "PostCompact", "SubagentStart", "SubagentStop",
    "Stop", "Interrupt", "SessionEnd",
]
assert len(xhooks) == 11, len(xhooks)
for ev in expected_codex:
    assert ev in xhooks, f"missing Codex hook {ev}"
    cmd = xhooks[ev][0]["hooks"][0]["command"]
    want = f'"${{PLUGIN_ROOT}}/skills/orbtile-connect/scripts/orbtile-connect.cmd" codex {ev}'
    assert cmd == want, (ev, cmd, want)

# Docs support matrix covers all 5 agents and matches contract URLs verbatim (FINDING-8)
support_doc = open(os.path.join(root, "docs/PLUGIN-SUPPORT.md")).read()
readme_doc = open(os.path.join(root, "README.md")).read()
codex_readme = open(os.path.join(root, "codex/orbtile/README.md")).read()
for agent in ("Claude Code", "Codex", "ZCode", "Antigravity", "Kimi Code"):
    assert agent in support_doc, f"docs/PLUGIN-SUPPORT.md missing {agent}"
    assert agent in readme_doc, f"README.md missing {agent}"
for doc_name, doc_text in (
    ("README.md", readme_doc),
    ("docs/PLUGIN-SUPPORT.md", support_doc),
    ("codex/orbtile/README.md", codex_readme),
):
    assert "codex plugin marketplace add https://github.com/Orbtile/orbtile-plugins" in doc_text, f"{doc_name} missing full Codex URL"
    assert "codex plugin marketplace add Orbtile/orbtile-plugins" not in doc_text, f"{doc_name} still has shorthand Codex marketplace arg"
assert "claude plugin marketplace add Orbtile/orbtile-plugins" in readme_doc
assert "claude plugin marketplace add Orbtile/orbtile-plugins" in support_doc
PY
then ok; else bad "manifest/hooks/docs validation failed"; fi

# Byte-identical copies & executable modes
cmp -s "$here/shared/orbtile-connect.sh" "$here/claude/orbtile/scripts/orbtile-connect.sh" && ok || bad "claude orbtile-connect.sh differs"
cmp -s "$here/shared/orbtile-connect.ps1" "$here/claude/orbtile/scripts/orbtile-connect.ps1" && ok || bad "claude orbtile-connect.ps1 differs"
cmp -s "$here/shared/orbtile-connect.sh" "$here/codex/orbtile/skills/orbtile-connect/scripts/orbtile-connect.sh" && ok || bad "codex orbtile-connect.sh differs"
cmp -s "$here/shared/orbtile-connect.ps1" "$here/codex/orbtile/skills/orbtile-connect/scripts/orbtile-connect.ps1" && ok || bad "codex orbtile-connect.ps1 differs"
cmp -s "$here/shared/orbtile-connect.cmd" "$here/codex/orbtile/skills/orbtile-connect/scripts/orbtile-connect.cmd" && ok || bad "codex orbtile-connect.cmd differs"
[ -x "$here/shared/orbtile-connect.sh" ] && [ -x "$here/claude/orbtile/scripts/orbtile-connect.sh" ] && [ -x "$here/codex/orbtile/skills/orbtile-connect/scripts/orbtile-connect.sh" ] && ok || bad "orbtile-connect.sh not executable"
[ -x "$here/shared/orbtile-connect.cmd" ] && [ -x "$here/codex/orbtile/skills/orbtile-connect/scripts/orbtile-connect.cmd" ] && ok || bad "orbtile-connect.cmd not executable"

# Zero UTF-8 em-dashes anywhere in shipped files + docs
if grep -rq "$(printf '\342\200\224')" "$here/claude" "$here/codex" "$here/antigravity" "$here/zcode" "$here/shared" "$here/.claude-plugin" "$here/.agents" "$here/logitech" "$here/docs" "$here/README.md"; then
    bad "em-dash found in shipped files or docs"
else
    ok
fi

echo "passed $pass, failed $fails"
[ "$fails" -eq 0 ]
