# Orbtile Control Link

Local loopback bridge that lets the [Orbtile](https://orbtile.com) desktop app focus a selected Antigravity conversation directly on Mac and Windows when you tap a tile, including conversations that are collapsed or not currently listed in the sidebar.

## How it works

- Runs a lightweight local sidecar (`control-link`) managed by Antigravity on Mac and Windows with zero visible sidecar panels added to your workspace.
- When you tap a conversation tile in Orbtile, Orbtile sends an authenticated local request over loopback (`127.0.0.1`) to switch the Antigravity window directly to that conversation UUID.
- If Orbtile Control Link is not installed, disabled, or unavailable, Orbtile leaves Antigravity untouched and falls back cleanly.

## Architecture and security

- **Loopback only:** Binds exclusively to `127.0.0.1`. The sidecar UI listener runs on Antigravity's assigned local web port (`ANTIGRAVITY_SIDECAR_WEB_PORT`), and the local control listener binds to `127.0.0.1:0`.
- **Owner-only discovery:** Writes `endpoint.json` atomically (`O_EXCL`, file mode `0600`) inside a `0700` sidecar runtime data directory (`ANTIGRAVITY_EXECUTABLE_DATA_DIR`), and removes it cleanly on exit when owned by the current process.
- **Strict request authentication:**
  - Rejects any non-loopback peer address (`403`).
  - Rejects any request carrying `Origin` or `Sec-Fetch-Site` headers (`403`).
  - Requires an exact `Host: 127.0.0.1:<port>` header (`403`).
  - Requires a per-process 32-byte random hex `Authorization: Bearer <token>` verified with `crypto.timingSafeEqual` (`401`).
  - Enforces `Content-Type: application/json` (`415`) and strict UUID validation on `cascadeId` (`400`).
- **Strict Content Security Policy:** Every sidecar UI response sends `Content-Security-Policy: default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'none'; img-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`.
- **Zero network egress:** Nothing leaves `127.0.0.1`. There is no telemetry, no remote server connection, and no access to prompt or conversation text.

## Install

You can install `orbtile-control-link` in any of three ways:

1. **Antigravity Marketplace:** Install **Orbtile Control Link** from the Antigravity Marketplace once published.
2. **Antigravity CLI:**
   ```
   agy plugin install orbtile-control-link@antigravity-plugins-partners
   ```
3. **Orbtile app:** Open **Settings > Agents > Antigravity** in Orbtile and click **Install Orbtile Control Link in Antigravity**.

## Support

- Website: https://orbtile.com
- Repository: https://github.com/Orbtile/orbtile-plugins
- Email: hello@orbtile.com

## License

MIT. Made by Orbtile Team.
