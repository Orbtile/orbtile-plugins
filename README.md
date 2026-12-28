# Orbtile plugins

Official agent, editor, and keypad plugins for [Orbtile](https://orbtile.com). All local plugins communicate only with the Orbtile desktop app on your machine and send nothing over the network.

## Core plugins (`orbtile`)

Each harness gets one `orbtile` plugin that combines dynamic lifecycle hooks (where the harness supports plugin-installed hooks) with the embedded live interactive Orbtile pad (MCP App over a local connection to Orbtile desktop, macOS 1.2.0+ / Windows 1.4.2+).

| Harness | Plugin | Capabilities | Install |
|---|---|---|---|
| Claude Code / Claude Desktop | [`orbtile`](claude/orbtile) | Live connect hooks (macOS, Windows, WSL2; auto-dedups with desktop hooks) + embedded Orbtile pad | `claude plugin marketplace add Orbtile/orbtile-plugins` then `claude plugin install orbtile@orbtile-public` (or Orbtile Settings > Agents > Claude > **Install pane** for Claude Desktop) |
| Codex app / CLI | [`orbtile`](codex/orbtile) | Live connect hooks (macOS, Windows, WSL2; auto-dedups with desktop hooks) + embedded Orbtile pad | `codex plugin marketplace add https://github.com/Orbtile/orbtile-plugins` then `codex plugin add orbtile@orbtile-public` (approve hooks once in `/hooks`), or Orbtile Settings > Agents > Codex > **Install pane** |
| Antigravity | [`orbtile`](antigravity/orbtile) | Embedded Orbtile side pane | Orbtile Settings > Agents > Antigravity > **Install pane**, or copy `antigravity/orbtile` into `~/.gemini/config/plugins/orbtile` |
| ZCode | [`orbtile`](zcode/orbtile) | Embedded Orbtile side panel | Orbtile Settings > Agents > ZCode > **Install pane**, or `zcode plugins marketplace add <clone>/zcode` then `zcode plugins install orbtile@orbtile-public` |

**Agents without plugin-installable lifecycle hooks:** **ZCode**, **Antigravity**, and **Kimi Code** do not allow agent plugins to register Orbtile lifecycle hooks (ZCode plugins support skills and MCP only; Antigravity plugins support skills, MCP, and sidecars only; Kimi Code has no plugin marketplace). Orbtile reads sessions from all three automatically (zero-install), and you can enable optional hooks from Orbtile app Setup or `orbtile --connect <agent>`. See [docs/PLUGIN-SUPPORT.md](docs/PLUGIN-SUPPORT.md) for the full matrix.

## Side pane as an MCP Bundle

[`mcpb`](mcpb) holds the live Orbtile pad as a local MCP server for apps that install MCP Bundles. It is listed in the official MCP registry as `com.orbtile/orbtile`.

## Starter and companion plugins

Each `orbtile-start` starter checks whether the Orbtile app is set up for its agent and tells you the one next step, if any. Starters send nothing anywhere.

| Agent | Plugin | Install |
|---|---|---|
| Claude Code | [`orbtile-start`](claude/orbtile-start) | `/plugin marketplace add Orbtile/orbtile-plugins` then `/plugin install orbtile-start@orbtile-public` |
| Codex | [`orbtile-start`](codex/orbtile-start) | `codex plugin marketplace add https://github.com/Orbtile/orbtile-plugins` then `codex plugin add orbtile-start@orbtile-public` |
| Antigravity | [`orbtile-start`](antigravity/orbtile-start) (skill only) | Copy the `antigravity/orbtile-start` folder into Antigravity's plugin folder, `~/.gemini/config/plugins/orbtile-start`. Google's docs also give `agy plugin install https://github.com/Orbtile/orbtile-plugins/antigravity/orbtile-start` (from Google's docs; not yet tested by us). |
| Antigravity | [`orbtile-control-link`](antigravity/orbtile-control-link) (Mac and Windows) | Install from the Antigravity Marketplace or from Orbtile Settings > Agents > Antigravity (`Install Orbtile Control Link in Antigravity`), or copy `antigravity/orbtile-control-link` into `~/.gemini/config/plugins/orbtile-control-link`. |
| ZCode | [`orbtile-start`](zcode/orbtile-start) (skill only) | From a clone of this repository: `zcode plugins marketplace add <path to the clone>/zcode`, then `zcode plugins install orbtile-start@orbtile-public` and `zcode plugins enable orbtile-start@orbtile-public` |

## Logi plugin for Logitech MX Creative Keypad

[Switch to Orbtile](logitech) adds one action for the Logitech MX Creative Keypad: press it and the Orbtile app takes over the keypad. If Orbtile is not installed, the key opens https://orbtile.com/download instead. Coming to the Logi Marketplace. The source here is MIT; the installed package is under the [Orbtile Plugin EULA](logitech/EULA.md).

## Elgato Stream Deck plugin (`com.orbtile.streamdeck`)

[Orbtile for Stream Deck](streamdeck/README.md) runs **Stream Deck mode**, driving live Orbtile session tiles and approvals inside Elgato's `Stream Deck` app over local IPC (`pane.sock` on macOS 1.3.0+ and HTTP loopback `%LOCALAPPDATA%\Orbtile\pane-endpoint.json` on Windows 1.4.3+) at up to 8 fps so you can mix Orbtile keys with Elgato actions (or switch to a bundled 6/8/15/32/36-key profile). Orbtile Desktop also offers **Native mode** in Settings for 30 fps direct USB HID rendering with no Elgato software in between.

## Tests

```sh
sh tests/test_orbtile_sh.sh
bash tests/test_orbtile_connect_plugin.sh
node tests/test_orbtile_control_link.mjs
(cd pane && npm ci && npm run typecheck && npm run build && npm test)
(cd streamdeck && npm ci && npm run typecheck && npm run build && npm run validate && npm test && npm run pack)
```

On Windows:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests\test_orbtile_ps1.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tests\test_orbtile_connect_ps1.ps1
```

## License

MIT. Made by Orbtile Team.
