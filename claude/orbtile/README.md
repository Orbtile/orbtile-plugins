# Orbtile for Claude

Connects Claude Code to the [Orbtile](https://orbtile.com) desktop app via dynamic lifecycle hooks and embeds the live interactive Orbtile pad in Claude Desktop's side panel.

## What it does

- **Live session hooks (Claude Code):** Discovers the running Orbtile desktop app dynamically at hook runtime so your live sessions appear on your keypad, even when Claude Code lives on a custom PATH, in a version manager, or inside WSL2.
  - **macOS:** Reads `~/Library/Application Support/Orbtile/run/hook-endpoint.json` (verified as a regular `0600` file owned by your user) and posts lifecycle events to Orbtile's Unix domain socket.
  - **Windows (Git Bash / PowerShell):** Reads `%LOCALAPPDATA%\Orbtile\hook-endpoint.json` or `endpoint.json` and forwards via `Orbtile.HookHelper.exe` / `orbtile-hook.exe` or a mutually authenticated HMAC-SHA256 named pipe handshake.
  - **WSL2:** Detects the Windows host `%LOCALAPPDATA%\Orbtile` directory and forwards through Windows interop when Orbtile is running.
  - **Automatic deduplication:** If Orbtile's desktop-managed Claude Code integration (`orbtile@orbtile`, `orbtile-enterprise@orbtile-enterprise`, or `--orbtile-claude-hook`) is already enabled in `~/.claude/settings.json`, the hooks stand down silently so events are never reported twice.
  - **Non-blocking:** Every hook runs with a short bounded timeout (1.5 seconds or less) and always exits `0` when Orbtile is closed.
- **Embedded live Orbtile pad (Claude Desktop & MCP App):** Connects locally to the Orbtile desktop app on Mac and Windows (sends nothing over the network) and opens the live interactive pad in Claude Desktop's side panel when you ask Claude to open Orbtile (`preferredDisplayMode: "fullscreen"`, `availableDisplayModes: ["inline", "fullscreen"]`), so you can monitor sessions, read Writing text, approve or deny requests, and answer questions without leaving your workspace. In Claude Code CLI, calling `open_orbtile` returns plain-text setup status or toggles the desktop overlay.

## Install

### Claude Code CLI

```
claude plugin marketplace add Orbtile/orbtile-plugins
claude plugin install orbtile@orbtile-public
```

Inside a Claude Code session you can also run:

```
/plugin marketplace add Orbtile/orbtile-plugins
/plugin install orbtile@orbtile-public
```

### Claude Desktop (embedded pad)

Open Orbtile Settings > Agents > Claude and click **Install pane** to configure Claude Desktop automatically.

For manual setup, add `orbtile` under `mcpServers` in Claude Desktop's `claude_desktop_config.json` pointing to `dist/server.mjs`, or pack this directory as a `.mcpb` Desktop Extension using `manifest.json`.

## Commands

- `/orbtile-status` checks that Claude Code can find Orbtile on this computer and that the hooks Orbtile installed are active.
- `/orbtile-test` sends a test event to the running Orbtile app and confirms it arrived.

## Remove

```
claude plugin uninstall orbtile@orbtile-public
```

## Requirements

- Node.js 20 or later for the embedded MCP App pad (bundled in Claude Desktop for `.mcpb` installs).
- Orbtile desktop app (1.2.0+ on macOS, 1.4.2+ on Windows for the embedded pad; 1.3.0+ for dynamic `hook-endpoint.json` discovery) from https://orbtile.com/download.

## License

MIT. Made by Orbtile Team.
