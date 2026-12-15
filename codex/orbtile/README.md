# Orbtile for Codex

Connects Codex to the [Orbtile](https://orbtile.com) desktop app through Codex lifecycle hooks, on the Mac, Windows and WSL2. Also embeds the live interactive Orbtile pad in the Codex app.

## Install

```
codex plugin marketplace add https://github.com/Orbtile/orbtile-plugins
codex plugin add orbtile@orbtile-public
```

Codex runs a plugin's hooks only after you approve them once in `/hooks` (Settings > Hooks in the Codex app).

## What it does

- **Dynamic hook discovery (no static secrets):**
  - **macOS:** Reads `~/Library/Application Support/Orbtile/run/hook-endpoint.json` (verified as a regular `0600` file owned by your user) and posts lifecycle events to `/h/<token>/codex/<Event>` over Orbtile's Unix socket.
  - **Windows:** Reads `%LOCALAPPDATA%\Orbtile\hook-endpoint.json` or `endpoint.json` and forwards over Orbtile's HMAC-SHA256 authenticated named pipe (or `Orbtile.HookHelper.exe` / `orbtile-hook.exe`).
  - **WSL2:** Discovers the Windows host `%LOCALAPPDATA%\Orbtile` endpoint and forwards via Windows interop when Orbtile is running.
  - **Automatic deduplication:** If Orbtile's desktop-managed Codex hooks (`orbtile-codex-hook` or `--orbtile-agent codex`) are already installed in `~/.codex/hooks.json`, the plugin hooks stand down silently so events are not duplicated.
  - **Non-blocking:** Hooks use a short bounded timeout (1.5 seconds or less) and always exit `0` when Orbtile is closed.
- **Embedded live Orbtile pad (Codex app & CLI):** Connects locally to the Orbtile desktop app on macOS and Windows (sends nothing over the network) and shows the live interactive pad inside the Codex app, so you can monitor sessions, open focus view, approve or deny prompts, and switch pages without leaving your workspace. In Codex CLI, calling `open_orbtile` reports desktop overlay status.

## Skill

Ask Codex to "check my Orbtile connection and send a test event" to run the `orbtile-connect` skill.

## Remove

```
codex plugin remove orbtile@orbtile-public
```

## Requirements

- Node.js 20 or later (for the embedded MCP App pad).
- Orbtile desktop app (1.2.0+ on macOS, 1.4.2+ on Windows) from https://orbtile.com/download.

## License

MIT. Made by Orbtile Team.
