# Orbtile Stream Deck Plugin (`com.orbtile.streamdeck`)

Official Elgato Stream Deck plugin (`SDKVersion: 3`, pure Node.js ESM bundle) connecting Elgato's Stream Deck app to Orbtile desktop.

## Modes: Stream Deck vs Native

- **Stream Deck mode (this plugin, up to 8 fps):** Orbtile renders live tiles over local IPC (`/v1/streamdeck/state` and `/v1/streamdeck/input`) inside Elgato's `Stream Deck` app. Supports mixing Orbtile keys alongside Elgato actions on the same page, or switching into bundled 6/8/15/32/36-key profiles (Mini, Neo, Plus, MK.2, XL, Plus XL; all but MK.2 are experimental, and feedback is welcome). WebSocket updates are capped at up to 8 fps per Elgato's plugin SDK guidance (`<= 5 fps` on 32-key XL, `0 fps` idle).
- **Native mode (Orbtile desktop app, 30 fps):** Orbtile drives Stream Deck hardware directly over USB HID at 30 fps (including smooth cross-key orb motion) with zero Elgato software in between. Toggle between **Native** and **Stream Deck** in Orbtile Settings under Keypad.

## Platform Support & Local IPC

- **macOS (Orbtile 1.3.0+):** Discovers `~/Library/Application Support/Orbtile/pane-endpoint.json` (`transport: "unix"`, Unix domain socket `pane.sock`, Bearer token auth).
- **Windows (Orbtile 1.4.3+):** Discovers `%LOCALAPPDATA%\Orbtile\pane-endpoint.json` (`transport: "http"`, loopback `http://127.0.0.1:<port>`, Bearer token auth).
- **Test override:** Set `ORBTILE_PANE_ENDPOINT_FILE=/path/to/pane-endpoint.json` to bind strictly to an isolated test daemon without falling back to user profile endpoints or launching `/Applications/Orbtile.app`.

## Build, Validate, Test & Pack

```sh
npm install
npm run typecheck
npm run build
npm run validate
npm test
npm run pack
```

Outputs `dist/com.orbtile.streamdeck.streamDeckPlugin` with zero compiled binary files.
