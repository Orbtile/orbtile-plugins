#!/bin/sh
# Orbtile live hook connector, shared by the Claude Code and Codex plugins in this repo.
# Source of truth: shared/orbtile-connect.sh. Each plugin carries an identical copy.
#
# Usage:
#   orbtile-connect.sh <agent> <Event>                 Forward hook JSON on stdin to running Orbtile.
#   orbtile-connect.sh <agent> --test-event [--source <src>]
#                                                      Send an OrbtilePing self-test event.
#   orbtile-connect.sh <agent> status                  Print local discovery and dedup status.
#   <agent>: claude | claude-code | codex
#
# Dynamic endpoint discovery only: no tokens or secrets are stored in this plugin.
# Always exits 0 in hook mode so it can never block or stall an agent session.

agent_raw="${1:-}"
mode_or_event="${2:-}"
test_source="onboarding_test"

# Allow shorthand: orbtile-connect.sh --test-event [--source <src>]
if [ "$agent_raw" = "--test-event" ]; then
    agent_raw="claude"
    mode_or_event="--test-event"
    shift 1
elif [ "$#" -ge 2 ]; then
    shift 2
else
    shift "$#"
fi

while [ "$#" -gt 0 ]; do
    case "$1" in
        --source)
            shift
            if [ "$#" -gt 0 ]; then
                test_source="$1"
                shift
            fi
            ;;
        --source=*)
            test_source="${1#--source=}"
            shift
            ;;
        *)
            shift
            ;;
    esac
done

case "$agent_raw" in
    claude|claude-code)
        agent="claude"
        canonical_agent="claude-code"
        helper_agent="claude"
        config_file="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"
        ;;
    codex)
        agent="codex"
        canonical_agent="codex"
        helper_agent="codex"
        config_file="${CODEX_HOME:-$HOME/.codex}/hooks.json"
        ;;
    *)
        exit 0
        ;;
esac

# Validate test source (alphanumeric + underscore only).
case "$test_source" in
    ""|*[!a-zA-Z0-9_]*) test_source="onboarding_test" ;;
esac

# Short bounded timeout so hooks never stall Claude Code or Codex (max 2s, default 1.5s).
timeout_sec="${ORBTILE_CONNECT_TIMEOUT:-1.5}"
case "$timeout_sec" in
    0.[1-9]|0.[1-9][0-9]|1|1.[0-9]|1.[0-9][0-9]|2|2.0) ;;
    *) timeout_sec="1.5" ;;
esac

# Platform detection (ORBTILE_CONNECT_OS and ORBTILE_WSL_PROC_VERSION are test overrides).
os_name="${ORBTILE_CONNECT_OS:-$(uname -s 2>/dev/null)}"
platform="other"
case "$os_name" in
    Darwin)
        platform="mac"
        ;;
    MINGW*|MSYS*|CYGWIN*|Windows*)
        platform="windows"
        ;;
    Linux)
        proc_ver="${ORBTILE_WSL_PROC_VERSION:-}"
        if [ -z "$proc_ver" ] && [ -r /proc/version ]; then
            proc_ver=$(cat /proc/version 2>/dev/null)
        fi
        case "$proc_ver" in
            *[Mm]icrosoft*|*MICROSOFT*|*[Ww][Ss][Ll]*)
                platform="wsl"
                ;;
            *)
                if [ -n "${WSL_INTEROP:-}" ] || [ -n "${WSL_DISTRO_NAME:-}" ]; then
                    platform="wsl"
                else
                    platform="linux"
                fi
                ;;
        esac
        ;;
esac

# Flatten a config file to one line for lightweight marker checks.
config_text() {
    [ -r "$config_file" ] && tr -d '\r\n' < "$config_file" 2>/dev/null
}

# Detect whether the desktop app's own hooks/plugin are active for this agent.
# Returns a human-readable marker on stdout if desktop integration is active, else empty.
desktop_marker() {
    text=$(config_text)
    [ -n "$text" ] || return 0
    case "$agent" in
        claude)
            # Desktop-managed plugin enabled in enabledPlugins (never matches orbtile@orbtile-public).
            id=$(printf '%s' "$text" | grep -Eo '"(orbtile@orbtile|orbtile-enterprise@orbtile-enterprise|orbtile-sandbox@orbtile-sandbox)"[[:space:]]*:[[:space:]]*true' | head -n 1 | cut -d '"' -f 2)
            if [ -n "$id" ]; then
                printf '%s\n' "plugin $id"
                return 0
            fi
            # Windows desktop app hook command marker.
            if printf '%s' "$text" | grep -q -- '--orbtile-claude-hook'; then
                printf '%s\n' "desktop --orbtile-claude-hook"
                return 0
            fi
            # Desktop marketplace directory path, unless the desktop plugin was explicitly disabled.
            if printf '%s' "$text" | grep -Eq '"path"[[:space:]]*:[[:space:]]*"[^"]*[Oo]rbtile[^"]*claude-plugin[/\\]*"'; then
                if ! printf '%s' "$text" | grep -Eq '"(orbtile@orbtile|orbtile-enterprise@orbtile-enterprise|orbtile-sandbox@orbtile-sandbox)"[[:space:]]*:[[:space:]]*false'; then
                    printf '%s\n' "desktop claude-plugin marketplace"
                    return 0
                fi
            fi
            ;;
        codex)
            # Desktop Mac/remote script or Windows HookHelper targeting Codex.
            if printf '%s' "$text" | grep -Eq -- 'orbtile(-[a-z]+)?-codex-hook'; then
                printf '%s\n' "desktop orbtile-codex-hook"
                return 0
            fi
            if printf '%s' "$text" | grep -Eq -- '--orbtile-agent["[:space:],]+codex'; then
                printf '%s\n' "desktop --orbtile-agent codex"
                return 0
            fi
            ;;
    esac
}

# Read octal mode and uid for a path (supports BSD stat on macOS and GNU stat on Linux).
stat_mode_uid() {
    if out=$(stat -f '%Lp %u' "$1" 2>/dev/null); then
        printf '%s\n' "$out"
        return 0
    fi
    if out=$(stat -c '%a %u' "$1" 2>/dev/null); then
        printf '%s\n' "$out"
        return 0
    fi
    return 1
}

# Validate POSIX endpoint file security: regular file, not symlink, current user, 0600 or 0400.
check_posix_endpoint_security() {
    ep="$1"
    [ -f "$ep" ] || return 1
    [ ! -L "$ep" ] || return 1
    mu=$(stat_mode_uid "$ep") || return 1
    mode=${mu%% *}
    uid=${mu##* }
    my_uid=$(id -u 2>/dev/null) || return 1
    [ "$uid" = "$my_uid" ] || return 1
    case "$mode" in
        400|0400|600|0600) return 0 ;;
        *) return 1 ;;
    esac
}

# Extract a JSON string field from a single-line JSON string (pure POSIX).
json_get_string() {
    json_line="$1"
    key="$2"
    printf '%s' "$json_line" | sed -n "s/.*\"${key}\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" | sed 's/\\\//\//g'
}

# Extract a JSON positive integer field from a single-line JSON string.
json_get_int() {
    json_line="$1"
    key="$2"
    printf '%s' "$json_line" | sed -n "s/.*\"${key}\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p"
}

# Validate token alphabet matching PluginGenerator.validate(token:): 1-128 of [A-Za-z0-9_-].
valid_token() {
    t="$1"
    [ -n "$t" ] || return 1
    [ "${#t}" -le 128 ] || return 1
    case "$t" in
        *[!A-Za-z0-9_-]*) return 1 ;;
    esac
    return 0
}

# Validate Unix socket path: absolute, <= 103 bytes, no quote or backslash, is a non-symlink socket.
valid_socket_path() {
    p="$1"
    case "$p" in
        /*) ;;
        *) return 1 ;;
    esac
    [ "${#p}" -le 103 ] || return 1
    case "$p" in
        *\"*|*\\*) return 1 ;;
    esac
    [ -S "$p" ] && [ ! -L "$p" ]
}

# Validate hook event name: ASCII identifier (prevents URL path traversal).
valid_event_name() {
    ev="$1"
    case "$ev" in
        [A-Za-z]*) ;;
        *) return 1 ;;
    esac
    [ "${#ev}" -le 64 ] || return 1
    case "$ev" in
        *[!A-Za-z0-9]*) return 1 ;;
    esac
    return 0
}

# Run a command with a bounded timeout when GNU timeout is present.
run_bounded() {
    if command -v timeout >/dev/null 2>&1; then
        timeout "${timeout_sec}s" "$@"
    else
        "$@"
    fi
}

# Find macOS/POSIX hook-endpoint.json path.
find_posix_endpoint_file() {
    if [ -n "${ORBTILE_HOOK_ENDPOINT_FILE:-}" ]; then
        if [ -e "$ORBTILE_HOOK_ENDPOINT_FILE" ]; then
            printf '%s\n' "$ORBTILE_HOOK_ENDPOINT_FILE"
            return 0
        fi
        return 1
    fi
    for cand in \
        "$HOME/Library/Application Support/Orbtile/run/hook-endpoint.json" \
        "$HOME/Library/Application Support/Orbtile Enterprise/run/hook-endpoint.json" \
        "$HOME/Library/Application Support/Orbtile Sandbox/run/hook-endpoint.json"; do
        if [ -e "$cand" ]; then
            printf '%s\n' "$cand"
            return 0
        fi
    done
    return 1
}

# Fallback socket lookup (only used when hook-endpoint.json omits path/socket or for status).
find_fallback_socket() {
    for cand in \
        "$HOME/Library/Application Support/Orbtile/run/hooks.sock" \
        "$HOME/Library/Application Support/Orbtile Enterprise/run/hooks.sock" \
        "$HOME/Library/Application Support/Orbtile Sandbox/run/hooks.sock" \
        "${TMPDIR:-/tmp}/orbtile/hooks.sock"; do
        if [ -S "$cand" ] && [ ! -L "$cand" ]; then
            printf '%s\n' "$cand"
            return 0
        fi
    done
    return 1
}

# Resolve Windows LOCALAPPDATA path in WSL2 without hanging.
resolve_wsl_localappdata() {
    if [ -n "${ORBTILE_WIN_LOCALAPPDATA:-}" ]; then
        printf '%s\n' "$ORBTILE_WIN_LOCALAPPDATA"
        return 0
    fi
    mnt_c="${ORBTILE_WSL_MNT_C:-/mnt/c}"
    # Try fast filesystem lookup first so we avoid spawning Windows processes on every hook.
    if [ -n "${USER:-}" ] && [ -d "$mnt_c/Users/$USER/AppData/Local" ]; then
        for sub in "Orbtile" "Orbtile Enterprise"; do
            if [ -f "$mnt_c/Users/$USER/AppData/Local/$sub/hook-endpoint.json" ] || \
               [ -f "$mnt_c/Users/$USER/AppData/Local/$sub/endpoint.json" ] || \
               [ -d "$mnt_c/Users/$USER/AppData/Local/$sub" ]; then
                printf '%s\n' "$mnt_c/Users/$USER/AppData/Local"
                return 0
            fi
        done
    fi
    # Scan /mnt/c/Users/*/AppData/Local/{Orbtile,Orbtile Enterprise} for an active endpoint file.
    if [ -d "$mnt_c/Users" ]; then
        for udir in "$mnt_c/Users"/*; do
            uname_dir=$(basename "$udir")
            case "$uname_dir" in
                Public|Default|"Default User"|"All Users") continue ;;
            esac
            for sub in "Orbtile" "Orbtile Enterprise"; do
                if [ -f "$udir/AppData/Local/$sub/hook-endpoint.json" ] || \
                   [ -f "$udir/AppData/Local/$sub/endpoint.json" ]; then
                    printf '%s\n' "$udir/AppData/Local"
                    return 0
                fi
            done
        done
    fi
    # Fallback to cmd.exe + wslpath when available.
    if command -v cmd.exe >/dev/null 2>&1 && command -v wslpath >/dev/null 2>&1; then
        win_la=$(run_bounded cmd.exe /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r\n')
        if [ -n "$win_la" ] && [ "$win_la" != "%LOCALAPPDATA%" ]; then
            unix_la=$(wslpath -u "$win_la" 2>/dev/null)
            if [ -n "$unix_la" ] && [ -d "$unix_la" ]; then
                printf '%s\n' "$unix_la"
                return 0
            fi
        fi
    fi
    return 1
}

# Find Windows endpoint file (endpoint.json or hook-endpoint.json) under LOCALAPPDATA.
find_windows_endpoint_file() {
    base_la="$1"
    if [ -n "${ORBTILE_HOOK_ENDPOINT_FILE:-}" ]; then
        if [ -f "$ORBTILE_HOOK_ENDPOINT_FILE" ] && [ ! -L "$ORBTILE_HOOK_ENDPOINT_FILE" ]; then
            printf '%s\n' "$ORBTILE_HOOK_ENDPOINT_FILE"
            return 0
        fi
        return 1
    fi
    [ -n "$base_la" ] || return 1
    for cand in \
        "$base_la/Orbtile/hook-endpoint.json" \
        "$base_la/Orbtile/endpoint.json" \
        "$base_la/Orbtile Enterprise/hook-endpoint.json" \
        "$base_la/Orbtile Enterprise/endpoint.json"; do
        if [ -f "$cand" ] && [ ! -L "$cand" ]; then
            printf '%s\n' "$cand"
            return 0
        fi
    done
    return 1
}

# Check whether a helper candidate sits under %LOCALAPPDATA%/Microsoft/WindowsApps (no .. traversal).
is_under_windows_apps() {
    cand_p="$1"
    la_p="$2"
    [ -n "$cand_p" ] && [ -n "$la_p" ] || return 1
    case "$cand_p" in
        *"/../"*|*"/.."|"../"*) return 1 ;;
    esac
    case "$cand_p" in
        "$la_p/Microsoft/WindowsApps/"*) return 0 ;;
        *) return 1 ;;
    esac
}

# Validate a Windows helper executable candidate.
# Store MSIX App Execution Aliases under Microsoft/WindowsApps are reparse points (appear as symlinks
# in WSL2/Git Bash), so allow symlinks ONLY under Microsoft/WindowsApps.
valid_windows_helper() {
    cand_h="$1"
    la_h="$2"
    [ -n "$cand_h" ] || return 1
    if is_under_windows_apps "$cand_h" "$la_h"; then
        if [ -f "$cand_h" ] || [ -L "$cand_h" ]; then
            [ ! -d "$cand_h" ] && return 0
        fi
        return 1
    fi
    [ -f "$cand_h" ] && [ ! -L "$cand_h" ]
}

# Resolve Windows HookHelper binary path (works in Git Bash and WSL2 interop).
find_windows_helper() {
    base_la="$1"
    ep_path="${2:-}"
    mnt_c="${ORBTILE_WSL_MNT_C:-/mnt/c}"
    if [ -n "${ORBTILE_HOOK_HELPER:-}" ]; then
        if valid_windows_helper "$ORBTILE_HOOK_HELPER" "$base_la"; then
            printf '%s\n' "$ORBTILE_HOOK_HELPER"
            return 0
        fi
        return 1
    fi
    if [ -n "$ep_path" ] && [ -f "$ep_path" ] && [ ! -L "$ep_path" ]; then
        ep_json=$(tr -d '\r\n' < "$ep_path" 2>/dev/null)
        ep_helper=$(json_get_string "$ep_json" "helper")
        if [ -z "$ep_helper" ]; then
            ep_helper=$(json_get_string "$ep_json" "Helper")
        fi
        if [ -n "$ep_helper" ]; then
            ep_helper=$(printf '%s' "$ep_helper" | sed 's/\\\\/\\/g')
            case "$ep_helper" in
                [A-Za-z]:\\*|[A-Za-z]:/*)
                    if [ "$platform" = "wsl" ]; then
                        if [ -n "${ORBTILE_WSL_MNT_C:-}" ]; then
                            case "$ep_helper" in
                                [Cc]:\\*|[Cc]:/*)
                                    rest=$(printf '%s' "$ep_helper" | sed 's/^[Cc]:[\\\/]//; s/\\/\//g')
                                    ep_helper="$mnt_c/$rest"
                                    ;;
                            esac
                        elif command -v wslpath >/dev/null 2>&1; then
                            ep_helper=$(wslpath -u "$ep_helper" 2>/dev/null || printf '%s' "$ep_helper")
                        fi
                    elif [ "$platform" = "windows" ] && command -v cygpath >/dev/null 2>&1; then
                        ep_helper=$(cygpath -u "$ep_helper" 2>/dev/null || printf '%s' "$ep_helper")
                    fi
                    ;;
            esac
            if valid_windows_helper "$ep_helper" "$base_la"; then
                printf '%s\n' "$ep_helper"
                return 0
            fi
        fi
    fi
    if [ -n "$base_la" ]; then
        for cand in \
            "$base_la/Microsoft/WindowsApps/orbtile-hook.exe" \
            "$base_la/Programs/Orbtile/Orbtile.HookHelper.exe" \
            "$base_la/Orbtile/Orbtile.HookHelper.exe"; do
            if valid_windows_helper "$cand" "$base_la"; then
                printf '%s\n' "$cand"
                return 0
            fi
        done
    fi
    if [ "$platform" = "windows" ]; then
        pf="${PROGRAMFILES:-${ProgramFiles:-}}"
        if [ -n "$pf" ] && command -v cygpath >/dev/null 2>&1; then
            pf=$(cygpath -u "$pf" 2>/dev/null || printf '%s' "$pf")
        fi
        for cand in \
            "${pf:-/c/Program Files}/Orbtile/Orbtile.HookHelper.exe" \
            "/c/Program Files/Orbtile/Orbtile.HookHelper.exe"; do
            if [ -f "$cand" ] && [ ! -L "$cand" ]; then
                printf '%s\n' "$cand"
                return 0
            fi
        done
    else
        if [ -f "$mnt_c/Program Files/Orbtile/Orbtile.HookHelper.exe" ] && [ ! -L "$mnt_c/Program Files/Orbtile/Orbtile.HookHelper.exe" ]; then
            printf '%s\n' "$mnt_c/Program Files/Orbtile/Orbtile.HookHelper.exe"
            return 0
        fi
    fi
    return 1
}

# Post event via POSIX Unix socket or localhost TCP using a 0600 curl config file (keeps token out of argv).
post_posix() {
    event="$1"
    is_test="$2"

    ep=$(find_posix_endpoint_file) || {
        if [ "$is_test" = "1" ]; then
            echo "FAIL: Orbtile hook-endpoint.json not found (is Orbtile running?)"
            return 1
        fi
        return 0
    }
    if ! check_posix_endpoint_security "$ep"; then
        if [ "$is_test" = "1" ]; then
            echo "FAIL: refusing to read $ep (must be a regular 0600 file owned by current user)"
            return 1
        fi
        return 0
    fi

    json_line=$(tr -d '\r\n' < "$ep" 2>/dev/null)
    token=$(json_get_string "$json_line" "token")
    if ! valid_token "$token"; then
        if [ "$is_test" = "1" ]; then
            echo "FAIL: invalid or missing token in $ep"
            return 1
        fi
        return 0
    fi

    transport=$(json_get_string "$json_line" "transport")
    sock_path=$(json_get_string "$json_line" "path")
    if [ -z "$sock_path" ]; then
        sock_path=$(json_get_string "$json_line" "socket")
    fi
    port=$(json_get_int "$json_line" "port")

    if [ "$agent" = "codex" ]; then
        route="/h/${token}/codex/${event}"
    else
        route="/h/${token}/${event}"
    fi

    curl_bin=$(command -v curl 2>/dev/null || printf '/usr/bin/curl')
    [ -x "$curl_bin" ] || {
        if [ "$is_test" = "1" ]; then
            echo "FAIL: curl not found"
            return 1
        fi
        return 0
    }

    old_umask=$(umask)
    umask 077
    rc_file=$(mktemp "${TMPDIR:-/tmp}/orbtile-connect.XXXXXX" 2>/dev/null) || {
        umask "$old_umask"
        return 0
    }
    umask "$old_umask"
    trap 'rm -f "$rc_file"' EXIT HUP INT TERM

    if [ "$transport" = "tcp" ] || { [ -z "$sock_path" ] && [ -n "$port" ]; }; then
        if [ -z "$port" ] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
            rm -f "$rc_file"
            if [ "$is_test" = "1" ]; then
                echo "FAIL: invalid TCP port in $ep"
                return 1
            fi
            return 0
        fi
        printf 'url = "http://127.0.0.1:%s%s"\n' "$port" "$route" > "$rc_file"
    else
        if [ -z "$sock_path" ]; then
            sock_path=$(find_fallback_socket) || true
        fi
        if ! valid_socket_path "$sock_path"; then
            rm -f "$rc_file"
            if [ "$is_test" = "1" ]; then
                echo "FAIL: Orbtile Unix socket not found or invalid"
                return 1
            fi
            return 0
        fi
        printf 'unix-socket = "%s"\nurl = "http://localhost%s"\n' "$sock_path" "$route" > "$rc_file"
    fi

    if [ "$is_test" = "1" ]; then
        payload=$(printf '{"hook_event_name":"OrbtilePing","orbtile_agent":"%s","source":"%s"}' "$canonical_agent" "$test_source")
        http_code=$(printf '%s' "$payload" | "$curl_bin" -q -s -m "$timeout_sec" --connect-timeout 1 --noproxy '*' \
            -H 'Content-Type: application/json' -H 'Expect:' -K "$rc_file" -X POST --data-binary @- \
            -o /dev/null -w '%{http_code}' 2>/dev/null)
        rm -f "$rc_file"
        if [ "$http_code" = "200" ]; then
            echo "OK (200): Orbtile received OrbtilePing for $canonical_agent (source=$test_source)"
            return 0
        else
            echo "FAIL (${http_code:-000}): Orbtile did not accept OrbtilePing for $canonical_agent"
            return 1
        fi
    fi

    if [ -t 0 ]; then
        printf '{}' | "$curl_bin" -q -s -m "$timeout_sec" --connect-timeout 1 --noproxy '*' \
            -H 'Content-Type: application/json' -H 'Expect:' -K "$rc_file" -X POST --data-binary @- \
            -o /dev/null 2>/dev/null
    else
        head -c 65536 | "$curl_bin" -q -s -m "$timeout_sec" --connect-timeout 1 --noproxy '*' \
            -H 'Content-Type: application/json' -H 'Expect:' -K "$rc_file" -X POST --data-binary @- \
            -o /dev/null 2>/dev/null
    fi
    rm -f "$rc_file"
    return 0
}

# Forward event on Windows (Git Bash) or WSL2 via HookHelper binary or PowerShell named-pipe client.
post_windows_or_wsl() {
    event="$1"
    is_test="$2"

    if [ "$platform" = "wsl" ]; then
        win_la=$(resolve_wsl_localappdata) || win_la=""
    else
        win_la="${ORBTILE_WIN_LOCALAPPDATA:-${LOCALAPPDATA:-}}"
    fi

    ep=$(find_windows_endpoint_file "$win_la") || ep=""
    helper=$(find_windows_helper "$win_la" "$ep") || helper=""

    # Fast exit when Orbtile is not running (no endpoint file and no explicit helper override).
    if [ -z "$ep" ] && [ -z "${ORBTILE_HOOK_HELPER:-}" ]; then
        if [ "$is_test" = "1" ]; then
            echo "FAIL: Orbtile endpoint file not found (is Orbtile running on Windows?)"
            return 1
        fi
        return 0
    fi

    script_dir=$(cd "$(dirname "$0")" && pwd)
    ps1_script="$script_dir/orbtile-connect.ps1"

    # When a helper executable is found (or injected via ORBTILE_HOOK_HELPER), delegate to it directly.
    if [ -n "$helper" ]; then
        if [ "$is_test" = "1" ]; then
            payload=$(printf '{"hook_event_name":"OrbtilePing","orbtile_agent":"%s","source":"%s"}' "$canonical_agent" "$test_source")
            out=$(printf '%s' "$payload" | run_bounded "$helper" --orbtile-ping --orbtile-agent "$helper_agent" --source "$test_source" 2>/dev/null)
            rc=$?
            out=$(printf '%s' "$out" | tr -d '\r\n')
            if [ "$rc" -eq 0 ] && { [ "$out" = "200" ] || [ "$out" = "OK" ]; }; then
                echo "OK (200): Orbtile received OrbtilePing for $canonical_agent via helper (source=$test_source)"
                return 0
            fi
            echo "FAIL (${out:-000}): Orbtile helper ping failed for $canonical_agent"
            return 1
        fi
        if [ -t 0 ]; then
            printf '{}' | run_bounded "$helper" --orbtile-agent "$helper_agent" --event "$event" >/dev/null 2>&1
        else
            head -c 65536 | run_bounded "$helper" --orbtile-agent "$helper_agent" --event "$event" >/dev/null 2>&1
        fi
        return 0
    fi

    # Fallback: use PowerShell named-pipe HMAC client (orbtile-connect.ps1).
    ps_bin=""
    if command -v powershell.exe >/dev/null 2>&1; then
        ps_bin=$(command -v powershell.exe)
    elif command -v powershell >/dev/null 2>&1; then
        ps_bin=$(command -v powershell)
    elif [ -x "${ORBTILE_WSL_MNT_C:-/mnt/c}/Windows/System32/WindowsPowerShell/v1.0/powershell.exe" ]; then
        ps_bin="${ORBTILE_WSL_MNT_C:-/mnt/c}/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
    fi

    if [ -z "$ps_bin" ] || [ ! -f "$ps1_script" ]; then
        if [ "$is_test" = "1" ]; then
            echo "FAIL: neither Orbtile.HookHelper.exe nor powershell.exe is available"
            return 1
        fi
        return 0
    fi

    ps_file_arg="$ps1_script"
    if [ "$platform" = "wsl" ] && command -v wslpath >/dev/null 2>&1; then
        ps_file_arg=$(wslpath -w "$ps1_script" 2>/dev/null || printf '%s' "$ps1_script")
    elif [ "$platform" = "windows" ] && command -v cygpath >/dev/null 2>&1; then
        ps_file_arg=$(cygpath -w "$ps1_script" 2>/dev/null || printf '%s' "$ps1_script")
    fi

    if [ "$is_test" = "1" ]; then
        run_bounded "$ps_bin" -NoProfile -ExecutionPolicy Bypass -File "$ps_file_arg" "$agent" --test-event --source "$test_source"
        return $?
    fi

    # Local dedup and cross-agent checks already passed; set ORBTILE_FORCE_PLUGIN=1 so
    # orbtile-connect.ps1 does not re-check Windows host desktop hooks and drop WSL2 events.
    if [ "$platform" = "wsl" ]; then
        case ":${WSLENV:-}:" in
            *:ORBTILE_FORCE_PLUGIN:*|*:ORBTILE_FORCE_PLUGIN/*:*) wslenv_val="$WSLENV" ;;
            ::) wslenv_val="ORBTILE_FORCE_PLUGIN" ;;
            *) wslenv_val="${WSLENV}:ORBTILE_FORCE_PLUGIN" ;;
        esac
        if [ -t 0 ]; then
            printf '{}' | run_bounded env ORBTILE_FORCE_PLUGIN=1 WSLENV="$wslenv_val" "$ps_bin" -NoProfile -ExecutionPolicy Bypass -File "$ps_file_arg" "$agent" "$event" >/dev/null 2>&1
        else
            head -c 65536 | run_bounded env ORBTILE_FORCE_PLUGIN=1 WSLENV="$wslenv_val" "$ps_bin" -NoProfile -ExecutionPolicy Bypass -File "$ps_file_arg" "$agent" "$event" >/dev/null 2>&1
        fi
    else
        if [ -t 0 ]; then
            printf '{}' | run_bounded env ORBTILE_FORCE_PLUGIN=1 "$ps_bin" -NoProfile -ExecutionPolicy Bypass -File "$ps_file_arg" "$agent" "$event" >/dev/null 2>&1
        else
            head -c 65536 | run_bounded env ORBTILE_FORCE_PLUGIN=1 "$ps_bin" -NoProfile -ExecutionPolicy Bypass -File "$ps_file_arg" "$agent" "$event" >/dev/null 2>&1
        fi
    fi
    return 0
}

# Human-readable status summary (never prints any token or secret).
show_status() {
    marker=$(desktop_marker)
    echo "Orbtile plugin status for $canonical_agent"
    echo "- Platform: $platform"
    if [ -n "$marker" ]; then
        echo "- Desktop integration: active ($marker in $config_file; plugin hooks stand down to avoid duplicate events)"
    else
        echo "- Desktop integration: not detected (plugin hooks active)"
    fi
    case "$platform" in
        mac|linux)
            if ep=$(find_posix_endpoint_file); then
                if check_posix_endpoint_security "$ep"; then
                    echo "- Running endpoint: found ($ep, 0600)"
                else
                    echo "- Running endpoint: rejected ($ep has unsafe permissions or ownership)"
                fi
            elif sock=$(find_fallback_socket); then
                echo "- Running endpoint: socket found ($sock), waiting for hook-endpoint.json"
            else
                echo "- Running endpoint: not found (Orbtile app does not appear to be running)"
            fi
            ;;
        windows|wsl)
            if [ "$platform" = "wsl" ]; then
                win_la=$(resolve_wsl_localappdata) || win_la=""
            else
                win_la="${ORBTILE_WIN_LOCALAPPDATA:-${LOCALAPPDATA:-}}"
            fi
            if ep=$(find_windows_endpoint_file "$win_la"); then
                echo "- Running endpoint: found ($ep)"
            else
                ep=""
                echo "- Running endpoint: not found (Orbtile app does not appear to be running on Windows)"
            fi
            if helper=$(find_windows_helper "$win_la" "$ep"); then
                echo "- Windows helper: found ($helper)"
            else
                echo "- Windows helper: not found (will use PowerShell named-pipe bridge)"
            fi
            ;;
        *)
            echo "- Running endpoint: unsupported platform ($platform)"
            ;;
    esac
    return 0
}

case "$mode_or_event" in
    status)
        show_status
        exit 0
        ;;
    --test-event)
        case "$platform" in
            mac) post_posix "OrbtilePing" 1; exit $? ;;
            windows|wsl) post_windows_or_wsl "OrbtilePing" 1; exit $? ;;
            linux)
                if [ -n "${ORBTILE_HOOK_ENDPOINT_FILE:-}" ]; then
                    post_posix "OrbtilePing" 1; exit $?
                fi
                echo "FAIL: Orbtile runs on macOS and Windows (or WSL2 with Windows host)"
                exit 1
                ;;
            *)
                echo "FAIL: unsupported platform ($platform)"
                exit 1
                ;;
        esac
        ;;
esac

# --- Standard hook forwarding mode (must NEVER stall and MUST ALWAYS exit 0) ---
valid_event_name "$mode_or_event" || exit 0

# Cross-agent isolation: ignore Claude plugin when loaded inside Codex or ZCode.
if [ "${ORBTILE_FORCE_PLUGIN:-0}" != "1" ]; then
    if [ "$agent" = "claude" ] && { [ -n "${PLUGIN_ROOT:-}" ] || [ -n "${ZCODE_PLUGIN_ROOT:-}" ]; }; then
        exit 0
    fi
fi

# Codex PermissionRequest runs before Codex picks a reviewer; never forward or hold.
if [ "$agent" = "codex" ] && [ "$mode_or_event" = "PermissionRequest" ]; then
    exit 0
fi

# Deduplicate against desktop-installed Orbtile hooks/plugin unless forced for tests.
if [ "${ORBTILE_FORCE_PLUGIN:-0}" != "1" ]; then
    if [ -n "$(desktop_marker)" ]; then
        exit 0
    fi
fi

case "$platform" in
    mac)
        post_posix "$mode_or_event" 0
        ;;
    windows|wsl)
        post_windows_or_wsl "$mode_or_event" 0
        ;;
    linux)
        if [ -n "${ORBTILE_HOOK_ENDPOINT_FILE:-}" ]; then
            post_posix "$mode_or_event" 0
        fi
        ;;
esac

exit 0
