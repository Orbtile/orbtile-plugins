# Orbtile Agent Plugin Support Matrix

This repository publishes two categories of plugins in the `orbtile-public` marketplace:

1. **Core plugins (`orbtile`):** Install Orbtile lifecycle hooks directly through the agent's own plugin system where supported (Claude Code and Codex, with dynamic running-app discovery on macOS, Windows, and WSL2) and embed the live interactive Orbtile pad (MCP App) in supported desktop harnesses (Claude Desktop, Codex app, Antigravity, and ZCode).
2. **Starter and companion plugins (`orbtile-start`, `orbtile-control-link`):** Help check setup or add companion sidecar capabilities without shipping lifecycle hooks.

Not every coding agent's plugin system allows a plugin to register lifecycle hooks. The table below states which agents support installing Orbtile lifecycle hooks through a plugin and what to use for the others.

## Support matrix

| Agent | Lifecycle hooks via agent plugin? | Plugin in `orbtile-public` | How to connect |
|---|---|---|---|
| **Claude Code** | **Yes (full native hooks)** | [`orbtile`](../claude/orbtile) (connect hooks + Claude Desktop pad) and starter [`orbtile-start`](../claude/orbtile-start) | `claude plugin marketplace add Orbtile/orbtile-plugins` then `claude plugin install orbtile@orbtile-public` |
| **Codex** | **Yes (hooks plugin, user trust required)** | [`orbtile`](../codex/orbtile) (connect hooks + Codex app pad) and starter [`orbtile-start`](../codex/orbtile-start) | `codex plugin marketplace add https://github.com/Orbtile/orbtile-plugins` then `codex plugin add orbtile@orbtile-public`, then approve in `/hooks` |
| **ZCode** | **No** | Embedded pad [`orbtile`](../zcode/orbtile) and starter [`orbtile-start`](../zcode/orbtile-start) | Orbtile reads ZCode tasks from local files automatically (zero-install). For the optional approval hook, use Orbtile app Setup (Settings > Agents > ZCode) or run `orbtile --connect zcode`. |
| **Antigravity desktop app** | **No** | Embedded pad [`orbtile`](../antigravity/orbtile), companion sidecar [`orbtile-control-link`](../antigravity/orbtile-control-link), and starter [`orbtile-start`](../antigravity/orbtile-start) | Orbtile reads Antigravity desktop app sessions automatically (zero-install). For optional status hooks, use Orbtile app Setup (Settings > Agents > Antigravity) or run `orbtile --connect antigravity`. |
| **Kimi Code** | **No** | None | Orbtile reads Kimi Code sessions automatically (zero-install). For optional `config.toml` hooks, use Orbtile app Setup (Settings > Agents > Kimi Code) or run `orbtile --connect kimi-code`. |

## Why some agents do not support lifecycle hook plugins

- **ZCode:** ZCode's plugin format (`.zcode-plugin/plugin.json`) supports skills and MCP servers, not lifecycle hook registration. Orbtile reads ZCode task files directly without a plugin, and installs the optional approval hook into `~/.zcode/cli/config.json` through the Orbtile app or `--connect zcode`.
- **Antigravity desktop app:** The Antigravity desktop app's plugin format (`plugin.json`) supports skills, MCP servers, and sidecars (such as `orbtile-control-link`), not `hooks.json` registration. Orbtile reads Antigravity desktop app summaries zero-install, and installs optional status hooks into `~/.gemini/config/hooks.json` through the Orbtile app or `--connect antigravity`.
- **Kimi Code:** Kimi Code does not have an agent plugin marketplace for lifecycle hooks. Orbtile reads Kimi Code sessions zero-install, and installs optional hooks into Kimi Code's `config.toml` through the Orbtile app or `--connect kimi-code`.

## How `orbtile@orbtile-public` discovers the running app

No static tokens or secrets are stored inside the plugin files. On each hook invocation:

- **macOS:** Reads `/Users/example/Library/Application Support/Orbtile/run/hook-endpoint.json` (verified as a regular `0600` file owned by the current user) and posts JSON to `http://localhost/h/<token>/<Event>` (Claude Code) or `http://localhost/h/<token>/codex/<Event>` (Codex) over the Unix domain socket.
- **Windows (Git Bash / PowerShell):** Reads `C:\Users\example\AppData\Local\Orbtile\hook-endpoint.json` or `endpoint.json` and forwards via `Orbtile.HookHelper.exe` / `orbtile-hook.exe` or a mutually authenticated HMAC-SHA256 named pipe handshake.
- **WSL2:** Detects the WSL kernel (`/proc/version`), resolves the Windows host `%LOCALAPPDATA%\Orbtile` directory, and forwards through Windows interop when Orbtile is running.
- **Desktop deduplication:** When desktop-managed hooks are already enabled (`orbtile@orbtile` or `--orbtile-claude-hook` in Claude Code settings; `orbtile-codex-hook` or `--orbtile-agent codex` in Codex `hooks.json`), the plugin stands down silently so events are never reported twice.
- **Quiet and bounded:** Hooks enforce a short timeout (1.5 seconds or less) and always exit `0` when Orbtile is not running.
