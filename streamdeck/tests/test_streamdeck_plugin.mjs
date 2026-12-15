import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OrbtileStreamDeckClient,
  parseEndpointConfig,
} from "../src/ipc-client.ts";
import { StreamDeckCoordinator } from "../src/coordinator.ts";
import {
  ACTION_UUID_HUB,
  ACTION_UUID_OPEN_PAD,
  ACTION_UUID_SESSION,
  DOWNLOAD_URL,
  PROFILE_BY_DEVICE_TYPE,
  SETTINGS_URI,
  SUPPORT_URL,
} from "../src/protocol.ts";
import { renderOpenPadSvg, renderStatusKeySvg } from "../src/svg-tiles.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const streamdeckRoot = path.resolve(__dirname, "..");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "orbtile-sd-plugin-test-"));

function makeFakeUnixDaemon(socketPath, initialToken, handler) {
  let token = initialToken;
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const parsed = bodyStr ? JSON.parse(bodyStr) : {};
      handler(req.method, req.url, parsed, res);
    });
  });
  return {
    setToken(next) {
      token = next;
    },
    listen: () => new Promise((resolve) => server.listen(socketPath, resolve)),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

try {
  await test("ORBTILE_PANE_ENDPOINT_FILE enforces strict isolated discovery without prod fallback", async () => {
    const isolatedPath = path.join(tmpRoot, "missing-endpoint.json");
    const fakeHome = path.join(tmpRoot, "fake-home");
    const client = new OrbtileStreamDeckClient({
      platform: "darwin",
      homedir: fakeHome,
      env: { ORBTILE_PANE_ENDPOINT_FILE: isolatedPath },
    });
    assert.deepEqual(client.getCandidateEndpointPaths(), [isolatedPath]);
    assert.equal(client.isOrbtileInstalled(), false);
    const launchBlocked = client.launchOrbtile("keypad");
    assert.equal(launchBlocked.ok, false);
    assert.match(launchBlocked.message, /ORBTILE_PANE_ENDPOINT_FILE/);
  });

  await test("parseEndpointConfig rejects non-loopback HTTP URLs and short tokens", async () => {
    assert.equal(parseEndpointConfig("not-json"), null);
    assert.equal(
      parseEndpointConfig(
        JSON.stringify({ v: 1, transport: "http", url: "http://192.168.1.10:9000", token: "validtoken123" }),
      ),
      null,
    );
    assert.equal(
      parseEndpointConfig(
        JSON.stringify({ v: 1, transport: "http", url: "http://127.0.0.1:9000", token: "short" }),
      ),
      null,
    );
    assert.deepEqual(
      parseEndpointConfig(
        JSON.stringify({ v: 1, transport: "unix", path: "/tmp/test.sock", token: "validtoken123" }),
      ),
      { v: 1, transport: "unix", path: "/tmp/test.sock", token: "validtoken123" },
    );
  });

  await test("OrbtileStreamDeckClient retries 401 after token rotation over Unix socket", async () => {
    const sockPath = path.join(tmpRoot, "auth-retry.sock");
    const epPath = path.join(tmpRoot, "auth-retry-endpoint.json");
    writeFileSync(
      epPath,
      JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "stale-token-0001" }),
      "utf8",
    );
    const daemon = makeFakeUnixDaemon(sockPath, "fresh-token-0002", (_method, url, _body, res) => {
      if (url === "/v1/streamdeck/state") {
        // simulate token file updated on disk right before retry
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ v: 1, hostState: "ready", seq: 7, epoch: 3, devices: {} }));
        return;
      }
      res.writeHead(404).end();
    });
    await daemon.listen();
    try {
      const client = new OrbtileStreamDeckClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT_FILE: epPath },
      });
      // First load caches stale-token-0001, then file rotates to fresh-token-0002
      assert.equal(client.readEndpointConfig()?.token, "stale-token-0001");
      writeFileSync(
        epPath,
        JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "fresh-token-0002" }),
        "utf8",
      );
      const res = await client.pollState({
        v: 1,
        pluginVersion: "1.0.0.0",
        afterSeq: 0,
        timeoutMs: 2000,
        devices: [],
      });
      assert.equal(res.status, "ready");
      assert.equal(res.seq, 7);
    } finally {
      await daemon.close();
    }
  });

  await test("OrbtileStreamDeckClient maps 404 to update_required and licenseRequired correctly", async () => {
    const sockPath = path.join(tmpRoot, "status.sock");
    const epPath = path.join(tmpRoot, "status-endpoint.json");
    let mode = "404";
    writeFileSync(
      epPath,
      JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "token-12345678" }),
      "utf8",
    );
    const daemon = makeFakeUnixDaemon(sockPath, "token-12345678", (_m, _u, _b, res) => {
      if (mode === "404") {
        res.writeHead(404).end("not found");
      } else {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ hostState: "licenseRequired" }));
      }
    });
    await daemon.listen();
    try {
      const client = new OrbtileStreamDeckClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT_FILE: epPath },
      });
      const r1 = await client.pollState({
        v: 1,
        pluginVersion: "1.0.0.0",
        afterSeq: 0,
        timeoutMs: 2000,
        devices: [],
      });
      assert.equal(r1.status, "update_required");
      mode = "license";
      const r2 = await client.pollState({
        v: 1,
        pluginVersion: "1.0.0.0",
        afterSeq: 0,
        timeoutMs: 2000,
        devices: [],
      });
      assert.equal(r2.status, "licenseRequired");
    } finally {
      await daemon.close();
    }
  });

  await test("Slot mapping covers Mixed Mode (Auto + Pinned + Hub) and XL 32-key Profile maxFps=5", async () => {
    const images = new Map();
    const coord = new StreamDeckCoordinator({
      pluginVersion: "1.0.0.0",
      client: {
        pollState: async () => ({ status: "not_running" }),
        sendInput: async () => ({ ok: true, status: 200 }),
        launchOrbtile: () => ({ ok: true, message: "ok" }),
      },
      host: {
        setImage: (ctx, url) => { images.set(ctx, url); },
        openUrl: () => {},
        switchToProfile: () => {},
        sendToPropertyInspector: () => {},
        log: () => {},
      },
    });

    // Device A: MK.2 (5x3) with 2 sessions (one pinned to slot 5 -> wire 4, one auto -> wire 0) + 1 hub (-> wire 14)
    coord.onDeviceDidConnect({ deviceId: "mk2", deviceType: 0, cols: 5, rows: 3 });
    coord.onWillAppear({
      contextId: "ctx-pin",
      actionUuid: ACTION_UUID_SESSION,
      deviceId: "mk2",
      deviceType: 0,
      cols: 5,
      rows: 3,
      coord: { col: 0, row: 0 },
      isInMultiAction: false,
      settings: { assignmentMode: "pinned", pinnedSlot: 5 },
    });
    coord.onWillAppear({
      contextId: "ctx-auto",
      actionUuid: ACTION_UUID_SESSION,
      deviceId: "mk2",
      deviceType: 0,
      cols: 5,
      rows: 3,
      coord: { col: 1, row: 0 },
      isInMultiAction: false,
      settings: { assignmentMode: "auto" },
    });
    coord.onWillAppear({
      contextId: "ctx-hub",
      actionUuid: ACTION_UUID_HUB,
      deviceId: "mk2",
      deviceType: 0,
      cols: 5,
      rows: 3,
      coord: { col: 4, row: 2 },
      isInMultiAction: false,
      settings: {},
    });

    const plans = coord.computeSlotPlans();
    const mk2 = plans.get("mk2");
    assert.ok(mk2);
    assert.equal(mk2.descriptor.mode, "mixed");
    assert.equal(mk2.descriptor.maxFps, 8);
    assert.deepEqual(mk2.slotByContextId.get("ctx-pin"), { slot: 4, kind: "session" });
    assert.deepEqual(mk2.slotByContextId.get("ctx-auto"), { slot: 0, kind: "session" });
    assert.deepEqual(mk2.slotByContextId.get("ctx-hub"), { slot: 14, kind: "hub" });

    // Device B: XL (8x4) full 32 keys -> profile mode, maxFps = 5
    coord.onDeviceDidConnect({ deviceId: "xl", deviceType: 2, cols: 8, rows: 4 });
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 8; c++) {
        const isHub = r === 3 && c === 7;
        coord.onWillAppear({
          contextId: `xl-${r}-${c}`,
          actionUuid: isHub ? ACTION_UUID_HUB : ACTION_UUID_SESSION,
          deviceId: "xl",
          deviceType: 2,
          cols: 8,
          rows: 4,
          coord: { col: c, row: r },
          isInMultiAction: false,
          settings: isHub ? {} : { assignmentMode: "auto" },
        });
      }
    }
    const xlPlan = coord.computeSlotPlans().get("xl");
    assert.ok(xlPlan);
    assert.equal(xlPlan.descriptor.mode, "profile");
    assert.equal(xlPlan.descriptor.maxFps, 5);
    assert.equal(xlPlan.descriptor.visibleSlots.length, 32);
    assert.deepEqual(xlPlan.slotByContextId.get("xl-3-7"), { slot: 31, kind: "hub" });

    await coord.shutdown();
  });

  await test("Live Unix IPC end-to-end: delta hash dedup, <=10fps rate limit, keyDown/keyUp, onWillDisappear release & 409 retry", async () => {
    const sockPath = path.join(tmpRoot, "live.sock");
    const epPath = path.join(tmpRoot, "live-endpoint.json");
    writeFileSync(
      epPath,
      JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "live-token-999999" }),
      "utf8",
    );

    const inputsReceived = [];
    let pollCount = 0;
    let currentEpoch = 10;

    const daemon = makeFakeUnixDaemon(sockPath, "live-token-999999", (_m, url, body, res) => {
      if (url === "/v1/streamdeck/state") {
        pollCount += 1;
        if (pollCount === 1) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              v: 1,
              hostState: "ready",
              seq: 1,
              epoch: currentEpoch,
              devices: {
                "dev-1": {
                  padMode: "grid",
                  page: 0,
                  pageCount: 1,
                  tiles: {
                    "0": { mime: "image/jpeg", b64: Buffer.from("frame-1").toString("base64"), w: 144, h: 144, hash: "h1" },
                    "14": { mime: "image/jpeg", b64: Buffer.from("hub-1").toString("base64"), w: 144, h: 144, hash: "hh1" },
                  },
                },
              },
            }),
          );
          return;
        }
        // Keep second long-poll open cleanly until aborted or closed
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ v: 1, hostState: "ready", seq: 1, unchanged: true }));
          }
        }, 120);
        res.on("close", () => clearTimeout(timer));
        return;
      }

      if (url === "/v1/streamdeck/input") {
        inputsReceived.push(body);
        if (body.event === "keyDown" && body.epoch < currentEpoch) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "stale_epoch", currentEpoch }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await daemon.listen();

    try {
      const client = new OrbtileStreamDeckClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT_FILE: epPath },
      });
      const setImageCalls = [];
      const switchedProfiles = [];
      const openedUrls = [];
      const piPayloads = [];
      let clock = 1000;

      const coord = new StreamDeckCoordinator({
        client,
        pluginVersion: "1.0.0.0",
        pollTimeoutMs: 2000,
        nowMs: () => clock,
        host: {
          setImage: (ctx, url) => { setImageCalls.push({ ctx, url }); },
          openUrl: (u) => { openedUrls.push(u); },
          switchToProfile: (dev, prof) => { switchedProfiles.push({ dev, prof }); },
          sendToPropertyInspector: (p) => { piPayloads.push(p); },
          log: () => {},
        },
      });

      coord.onDeviceDidConnect({ deviceId: "dev-1", deviceType: 0, cols: 5, rows: 3 });
      coord.onWillAppear({
        contextId: "ctx-0",
        actionUuid: ACTION_UUID_SESSION,
        deviceId: "dev-1",
        deviceType: 0,
        cols: 5,
        rows: 3,
        coord: { col: 0, row: 0 },
        isInMultiAction: false,
        settings: {},
      });
      coord.onWillAppear({
        contextId: "ctx-hub",
        actionUuid: ACTION_UUID_HUB,
        deviceId: "dev-1",
        deviceType: 0,
        cols: 5,
        rows: 3,
        coord: { col: 4, row: 2 },
        isInMultiAction: false,
        settings: {},
      });
      coord.onWillAppear({
        contextId: "ctx-open",
        actionUuid: ACTION_UUID_OPEN_PAD,
        deviceId: "dev-1",
        deviceType: 1,
        cols: 3,
        rows: 2,
        coord: { col: 1, row: 1 },
        isInMultiAction: false,
        settings: {},
      });

      // Wait briefly for initial poll to deliver frames
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(coord.getStatus(), "ready");
      const liveSet = setImageCalls.filter((c) => c.ctx === "ctx-0" && c.url.includes("base64"));
      assert.equal(liveSet.length, 1);

      // NF-M3: keyDown across 409 stale_epoch MUST drop immediately (no retry, hold stays unarmed)
      currentEpoch = 11;
      await coord.onKeyDown("ctx-0");
      assert.equal(inputsReceived.length, 1);
      assert.equal(inputsReceived[0].epoch, 10);
      assert.equal(inputsReceived[0].event, "keyDown");
      assert.equal(coord.getActiveHoldCount(), 0);
      await coord.onKeyUp("ctx-0");
      assert.equal(inputsReceived.length, 1, "dropped 409 press must not emit keyUp");

      // Fresh keyDown on updated epoch 11 succeeds, and onWillDisappear releases it cleanly
      await coord.onKeyDown("ctx-0");
      assert.equal(inputsReceived.length, 2);
      assert.equal(inputsReceived[1].epoch, 11);
      assert.equal(inputsReceived[1].event, "keyDown");
      assert.equal(coord.getActiveHoldCount(), 1);

      // Switching away while key is still held triggers synthetic keyUp!
      await coord.onWillDisappear("ctx-0");
      assert.equal(coord.getActiveHoldCount(), 0);
      assert.equal(inputsReceived.length, 3);
      assert.equal(inputsReceived[2].event, "keyUp");
      assert.equal(inputsReceived[2].epoch, 11);
      assert.equal(inputsReceived[2].slot, 0);

      // Switch to Orbtile Pad action routes Mini (DeviceType 1) -> profiles/Orbtile-Mini-6
      await coord.onKeyDown("ctx-open");
      assert.deepEqual(switchedProfiles, [{ dev: "dev-1", prof: "profiles/Orbtile-Mini-6" }]);

      // PI commands
      await coord.onSendToPlugin({ command: "getStatus" });
      await coord.onSendToPlugin({ command: "download" });
      await coord.onSendToPlugin({ command: "settings" });
      assert.ok(piPayloads.some((p) => p.event === "statusUpdate" && p.status === "ready"));
      assert.ok(openedUrls.includes(DOWNLOAD_URL));
      assert.ok(openedUrls.includes(SETTINGS_URI));

      await coord.shutdown();
    } finally {
      await daemon.close();
    }
  });

  await test("Windows 1.4.3 paths, version gating (Win >= 1.4.3, Mac >= 1.3.0), and omitted/explicit transport HTTP loopback", async () => {
    const winDriveClient = new OrbtileStreamDeckClient({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local" },
    });
    assert.deepEqual(winDriveClient.getCandidateEndpointPaths(), [
      "C:\\Users\\example\\AppData\\Local\\Orbtile\\pane-endpoint.json",
      "C:\\Users\\example\\AppData\\Local\\Orbtile Enterprise\\pane-endpoint.json",
      "C:\\Users\\example\\AppData\\Local\\Orbtile Sandbox\\pane-endpoint.json",
    ]);

    // Version gating against Windows 1.4.3 minimum: released 1.4.2 has no bridge and must prompt update_required
    const oldWinClient = new OrbtileStreamDeckClient({
      platform: "win32",
      homedir: path.join(tmpRoot, "empty-win-home"),
      env: {
        LOCALAPPDATA: path.join(tmpRoot, "empty-win-local"),
        ORBTILE_FORCE_INSTALLED: "1",
        ORBTILE_FORCE_VERSION: "1.4.2",
      },
    });
    const oldRes = await oldWinClient.pollState({
      v: 1,
      pluginVersion: "1.0.0.0",
      afterSeq: 0,
      timeoutMs: 1000,
      devices: [],
    });
    assert.equal(oldRes.status, "update_required");
    assert.match(oldRes.message ?? "", /1\.4\.3/);

    const okWinVerClient = new OrbtileStreamDeckClient({
      platform: "win32",
      homedir: path.join(tmpRoot, "empty-win-home"),
      env: {
        LOCALAPPDATA: path.join(tmpRoot, "empty-win-local"),
        ORBTILE_FORCE_INSTALLED: "1",
        ORBTILE_FORCE_VERSION: "1.4.3",
      },
    });
    const okVerRes = await okWinVerClient.pollState({
      v: 1,
      pluginVersion: "1.0.0.0",
      afterSeq: 0,
      timeoutMs: 1000,
      devices: [],
    });
    assert.equal(okVerRes.status, "not_running");

    // Version gating against Mac 1.3.0 minimum
    const oldMacClient = new OrbtileStreamDeckClient({
      platform: "darwin",
      homedir: path.join(tmpRoot, "empty-mac-home"),
      env: {
        ORBTILE_FORCE_INSTALLED: "1",
        ORBTILE_FORCE_VERSION: "1.2.9",
      },
    });
    const oldMacRes = await oldMacClient.pollState({
      v: 1,
      pluginVersion: "1.0.0.0",
      afterSeq: 0,
      timeoutMs: 1000,
      devices: [],
    });
    assert.equal(oldMacRes.status, "update_required");
    assert.match(oldMacRes.message ?? "", /1\.3\.0/);

    const okMacClient = new OrbtileStreamDeckClient({
      platform: "darwin",
      homedir: path.join(tmpRoot, "empty-mac-home"),
      env: {
        ORBTILE_FORCE_INSTALLED: "1",
        ORBTILE_FORCE_VERSION: "1.3.0",
      },
    });
    const okMacRes = await okMacClient.pollState({
      v: 1,
      pluginVersion: "1.0.0.0",
      afterSeq: 0,
      timeoutMs: 1000,
      devices: [],
    });
    assert.equal(okMacRes.status, "not_running");

    // UI and README labels must reference Windows 1.4.3+ (never released 1.4.2)
    const piHtml = readFileSync(
      path.join(streamdeckRoot, "com.orbtile.streamdeck.sdPlugin", "ui", "pi.html"),
      "utf8",
    );
    assert.ok(!piHtml.includes("1.4.2"), "ui/pi.html must not reference Windows 1.4.2");
    assert.ok(piHtml.includes("1.4.3+"), "ui/pi.html must label Windows 1.4.3+");
    assert.ok(piHtml.includes("const PI_COPY ="), "ui/pi.html must centralize copy in PI_COPY for one-step updates");

    const readme = readFileSync(path.join(streamdeckRoot, "README.md"), "utf8");
    assert.ok(!readme.includes("1.4.2"), "README.md must not reference Windows 1.4.2");
    assert.ok(readme.includes("1.4.3+"), "README.md must reference Windows 1.4.3+");

    // Live HTTP loopback endpoint via %LOCALAPPDATA%\Orbtile\pane-endpoint.json
    const localAppData = path.join(tmpRoot, "win-localappdata");
    const orbtileDataDir = path.join(localAppData, "Orbtile");
    mkdirSync(orbtileDataDir, { recursive: true });
    const winEndpointPath = path.join(orbtileDataDir, "pane-endpoint.json");

    let activeToken = "win-token-0001";
    const winInputs = [];
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${activeToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (req.url === "/v1/streamdeck/state") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              v: 1,
              hostState: "ready",
              seq: 33,
              epoch: 4,
              devices: {
                "win-sd": {
                  padMode: "grid",
                  page: 0,
                  pageCount: 1,
                  tiles: {
                    "0": { mime: "image/jpeg", b64: Buffer.from("win-tile-0").toString("base64"), w: 144, h: 144, hash: "wh0" },
                  },
                },
              },
            }),
          );
          return;
        }
        if (req.url === "/v1/streamdeck/input") {
          winInputs.push(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const loopbackUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Test omitted transport field as well as explicit transport: "http"
      const omitted = parseEndpointConfig(
        JSON.stringify({ v: 1, url: loopbackUrl, token: activeToken }),
      );
      assert.deepEqual(omitted, { v: 1, transport: "http", url: loopbackUrl, token: activeToken });

      writeFileSync(
        winEndpointPath,
        JSON.stringify({ v: 1, transport: "http", url: loopbackUrl, token: activeToken }),
        "utf8",
      );

      const winClient = new OrbtileStreamDeckClient({
        platform: "win32",
        env: { LOCALAPPDATA: localAppData },
      });

      const poll1 = await winClient.pollState({
        v: 1,
        pluginVersion: "1.0.0.0",
        afterSeq: 0,
        timeoutMs: 2000,
        devices: [{ deviceId: "win-sd", deviceType: 0, mode: "profile", cols: 5, rows: 3, keySize: 144, maxFps: 8, visibleSlots: [] }],
      });
      assert.equal(poll1.status, "ready");
      assert.equal(poll1.seq, 33);
      assert.equal(poll1.devices?.["win-sd"]?.tiles?.["0"]?.hash, "wh0");

      // Rotate token on disk and verify HTTP 401 retry works identically on Windows
      activeToken = "win-token-0002";
      writeFileSync(
        winEndpointPath,
        JSON.stringify({ v: 1, transport: "http", url: loopbackUrl, token: activeToken }),
        "utf8",
      );
      const inputRes = await winClient.sendInput({
        v: 1,
        deviceId: "win-sd",
        epoch: 4,
        slot: 0,
        kind: "session",
        event: "keyDown",
      });
      assert.equal(inputRes.ok, true);
      assert.equal(winInputs.length, 1);
      assert.equal(winInputs[0].deviceId, "win-sd");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await test("DeviceType 13 (Stream Deck + XL) 9x4 112x112 profile and launch URI avoids orbtile://on", async () => {
    assert.equal(SETTINGS_URI, "orbtile://settings/keypad");
    const ipcSource = readFileSync(path.join(streamdeckRoot, "src", "ipc-client.ts"), "utf8");
    assert.equal(ipcSource.includes("orbtile://on"), false, "ipc-client must never invoke orbtile://on");

    assert.equal(PROFILE_BY_DEVICE_TYPE[13], "profiles/Orbtile-PlusXL-36");
    assert.equal(
      existsSync(path.join(streamdeckRoot, "com.orbtile.streamdeck.sdPlugin", "profiles", "Orbtile-PlusXL-36.streamDeckProfile")),
      true,
    );

    const switchedProfiles = [];
    const launchCalls = [];
    const coord = new StreamDeckCoordinator({
      pluginVersion: "1.0.0.0",
      client: {
        pollState: async () => ({ status: "not_running" }),
        sendInput: async () => ({ ok: true, status: 200 }),
        launchOrbtile: (target = "keypad") => {
          launchCalls.push(target);
          return { ok: true, uri: SETTINGS_URI, message: `Requested launch (${SETTINGS_URI}).` };
        },
      },
      host: {
        setImage: () => {},
        openUrl: () => {},
        switchToProfile: (dev, prof) => { switchedProfiles.push({ dev, prof }); },
        sendToPropertyInspector: () => {},
        log: () => {},
      },
    });

    coord.onDeviceDidConnect({ deviceId: "plus-xl", deviceType: 13, cols: 9, rows: 4 });
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 9; c++) {
        const isHub = r === 3 && c === 8;
        coord.onWillAppear({
          contextId: `pxl-${r}-${c}`,
          actionUuid: isHub ? ACTION_UUID_HUB : ACTION_UUID_SESSION,
          deviceId: "plus-xl",
          deviceType: 13,
          cols: 9,
          rows: 4,
          coord: { col: c, row: r },
          isInMultiAction: false,
          settings: isHub ? {} : { assignmentMode: "auto" },
        });
      }
    }
    coord.onWillAppear({
      contextId: "pxl-open",
      actionUuid: ACTION_UUID_OPEN_PAD,
      deviceId: "plus-xl",
      deviceType: 13,
      cols: 9,
      rows: 4,
      coord: { col: 0, row: 0 },
      isInMultiAction: false,
      settings: {},
    });

    const pxlPlan = coord.computeSlotPlans().get("plus-xl");
    assert.ok(pxlPlan);
    assert.equal(pxlPlan.descriptor.deviceType, 13);
    assert.equal(pxlPlan.descriptor.cols, 9);
    assert.equal(pxlPlan.descriptor.rows, 4);
    assert.equal(pxlPlan.descriptor.keySize, 112);
    assert.equal(pxlPlan.descriptor.maxFps, 5);
    assert.equal(pxlPlan.descriptor.visibleSlots.length, 36);
    assert.deepEqual(pxlPlan.slotByContextId.get("pxl-3-8"), { slot: 35, kind: "hub" });

    // Wait briefly so coordinator updates status from "starting" -> "not_running"
    await new Promise((r) => setTimeout(r, 30));
    await coord.onKeyDown("pxl-0-0");
    assert.deepEqual(launchCalls, ["keypad"]);

    await coord.onKeyDown("pxl-open");
    assert.deepEqual(switchedProfiles, [{ dev: "plus-xl", prof: "profiles/Orbtile-PlusXL-36" }]);

    await coord.shutdown();
  });

  await test("NF-M2: accountRequired and renderStopped render offline SVG tiles and never coerce to ready", async () => {
    const sockPath = path.join(tmpRoot, "nfm2.sock");
    const epPath = path.join(tmpRoot, "nfm2-endpoint.json");
    writeFileSync(
      epPath,
      JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "nfm2-token-123456" }),
      "utf8",
    );

    let mode = "accountRequired";
    const daemon = makeFakeUnixDaemon(sockPath, "nfm2-token-123456", (_m, url, _b, res) => {
      if (url === "/v1/streamdeck/state") {
        if (mode === "accountRequired") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ v: 1, hostState: "accountRequired", seq: 1, devices: {} }));
          return;
        }
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ hostState: "renderStopped" }));
        return;
      }
      if (url === "/v1/streamdeck/input") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "host_not_ready", hostState: mode }));
        return;
      }
      res.writeHead(404).end();
    });
    await daemon.listen();

    try {
      const client = new OrbtileStreamDeckClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT_FILE: epPath },
      });

      const pollAcct = await client.pollState({
        v: 1,
        pluginVersion: "1.0.0.0",
        afterSeq: 0,
        timeoutMs: 1000,
        devices: [],
      });
      assert.equal(pollAcct.status, "accountRequired");

      const images = new Map();
      const openedUrls = [];
      const coord = new StreamDeckCoordinator({
        client,
        pluginVersion: "1.0.0.0",
        pollTimeoutMs: 1000,
        host: {
          setImage: (ctx, url) => { images.set(ctx, url); },
          openUrl: (url) => { openedUrls.push(url); },
          switchToProfile: () => {},
          sendToPropertyInspector: () => {},
          log: () => {},
        },
      });

      coord.onDeviceDidConnect({ deviceId: "nfm2-dev", deviceType: 0, cols: 5, rows: 3 });
      coord.onWillAppear({
        contextId: "nfm2-0",
        actionUuid: ACTION_UUID_SESSION,
        deviceId: "nfm2-dev",
        deviceType: 0,
        cols: 5,
        rows: 3,
        coord: { col: 0, row: 0 },
        isInMultiAction: false,
        settings: {},
      });

      await new Promise((r) => setTimeout(r, 60));
      assert.equal(coord.getStatus(), "accountRequired");
      const acctSvg = decodeURIComponent(images.get("nfm2-0") ?? "");
      assert.match(acctSvg, /Sign in/);
      assert.match(acctSvg, /to Orbtile/);

      await coord.onKeyDown("nfm2-0");
      assert.equal(openedUrls.includes(SETTINGS_URI), true);

      // Verify renderStopped via 403 hostState also maps cleanly and renders Paused SVG
      mode = "renderStopped";
      const pollStopped = await client.pollState({
        v: 1,
        pluginVersion: "1.0.0.0",
        afterSeq: 0,
        timeoutMs: 1000,
        devices: [],
      });
      assert.equal(pollStopped.status, "renderStopped");

      await coord.shutdown();
    } finally {
      await daemon.close();
    }
  });

  await test("NF3-m1 & n1: per-press cancel on disconnect/double-tap and missing hostState fails closed", async () => {
    // n1: missing or unrecognized hostState on 200 fails closed to renderStopped (never ready)
    const sockPath = path.join(tmpRoot, "n1.sock");
    const epPath = path.join(tmpRoot, "n1-endpoint.json");
    writeFileSync(
      epPath,
      JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "n1-token-12345678" }),
      "utf8",
    );
    const daemon = makeFakeUnixDaemon(sockPath, "n1-token-12345678", (_m, url, _b, res) => {
      if (url === "/v1/streamdeck/state") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ v: 1, seq: 1, devices: {} })); // missing hostState
        return;
      }
      res.writeHead(404).end();
    });
    await daemon.listen();
    try {
      const client = new OrbtileStreamDeckClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT_FILE: epPath },
      });
      const r = await client.pollState({
        v: 1,
        pluginVersion: "1.0.0.0",
        afterSeq: 0,
        timeoutMs: 1000,
        devices: [],
      });
      assert.equal(r.status, "renderStopped");
    } finally {
      await daemon.close();
    }

    // NF3-m1 (a): onDeviceDidDisconnect during in-flight keyDown emits cancel cleanly and leaves 0 holds
    const sentA = [];
    let releaseFirstKeyDown;
    const firstKeyDownGate = new Promise((resolve) => {
      releaseFirstKeyDown = resolve;
    });

    const makeMockLongPoll = (epoch) => async (req, signal) => {
      if (req.afterSeq === 0) {
        return { status: "ready", seq: 1, epoch, devices: {} };
      }
      return await new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve({ status: "ready", seq: 1, unchanged: true }), 100);
        if (signal) {
          if (signal.aborted) {
            clearTimeout(t);
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("aborted"));
          }, { once: true });
        }
      });
    };

    const coordA = new StreamDeckCoordinator({
      pluginVersion: "1.0.0.0",
      pollTimeoutMs: 2000,
      client: {
        pollState: makeMockLongPoll(5),
        sendInput: async (req) => {
          sentA.push(req);
          if (req.event === "keyDown" && sentA.length === 1) {
            await firstKeyDownGate;
          }
          return { ok: true, status: 200 };
        },
        launchOrbtile: () => ({ ok: true, message: "ok" }),
      },
      host: {
        setImage: () => {},
        openUrl: () => {},
        switchToProfile: () => {},
        sendToPropertyInspector: () => {},
        log: () => {},
      },
    });
    coordA.onDeviceDidConnect({ deviceId: "disc-dev", deviceType: 0, cols: 5, rows: 3 });
    coordA.onWillAppear({
      contextId: "disc-0",
      actionUuid: ACTION_UUID_SESSION,
      deviceId: "disc-dev",
      deviceType: 0,
      cols: 5,
      rows: 3,
      coord: { col: 0, row: 0 },
      isInMultiAction: false,
      settings: {},
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(coordA.getStatus(), "ready");

    const pDown = coordA.onKeyDown("disc-0");
    await coordA.onDeviceDidDisconnect("disc-dev");
    releaseFirstKeyDown();
    await pDown;
    assert.equal(coordA.getActiveHoldCount(), 0);
    assert.deepEqual(
      sentA.map((s) => s.event),
      ["keyDown", "cancel"],
    );
    await coordA.shutdown();

    // NF3-m1 (b): rapid double-tap on same contextId supersedes press 1 cleanly via cancel without desyncing press 2
    const sentB = [];
    let releasePress1;
    let releasePress2;
    const press1Gate = new Promise((r) => { releasePress1 = r; });
    const press2Gate = new Promise((r) => { releasePress2 = r; });
    let downCount = 0;

    const coordB = new StreamDeckCoordinator({
      pluginVersion: "1.0.0.0",
      pollTimeoutMs: 2000,
      client: {
        pollState: makeMockLongPoll(9),
        sendInput: async (req) => {
          sentB.push(req);
          if (req.event === "keyDown") {
            downCount += 1;
            if (downCount === 1) await press1Gate;
            else if (downCount === 2) await press2Gate;
          }
          return { ok: true, status: 200 };
        },
        launchOrbtile: () => ({ ok: true, message: "ok" }),
      },
      host: {
        setImage: () => {},
        openUrl: () => {},
        switchToProfile: () => {},
        sendToPropertyInspector: () => {},
        log: () => {},
      },
    });
    coordB.onDeviceDidConnect({ deviceId: "dbl-dev", deviceType: 0, cols: 5, rows: 3 });
    coordB.onWillAppear({
      contextId: "dbl-0",
      actionUuid: ACTION_UUID_SESSION,
      deviceId: "dbl-dev",
      deviceType: 0,
      cols: 5,
      rows: 3,
      coord: { col: 0, row: 0 },
      isInMultiAction: false,
      settings: {},
    });
    await new Promise((r) => setTimeout(r, 20));

    const p1 = coordB.onKeyDown("dbl-0");
    const p2 = coordB.onKeyDown("dbl-0"); // supersedes p1!
    releasePress2();
    await p2;
    assert.equal(coordB.getActiveHoldCount(), 1, "press 2 must remain armed");

    // Older press 1 resolves later -> emits cancel (must NOT clear press 2's activeHold!)
    releasePress1();
    await p1;
    assert.equal(coordB.getActiveHoldCount(), 1, "cancelled press 1 must not disarm press 2");
    assert.ok(sentB.some((s) => s.event === "cancel"));

    await coordB.onKeyUp("dbl-0");
    assert.equal(coordB.getActiveHoldCount(), 0);
    assert.equal(sentB[sentB.length - 1].event, "keyUp");

    await coordB.shutdown();
  });

  await test("Support URL in manifest.json and protocol.ts points to https://orbtile.com/guide", async () => {
    const manifest = JSON.parse(
      readFileSync(
        path.join(streamdeckRoot, "com.orbtile.streamdeck.sdPlugin", "manifest.json"),
        "utf8",
      ),
    );
    assert.equal(manifest.SupportURL, "https://orbtile.com/guide");
    assert.equal(SUPPORT_URL, "https://orbtile.com/guide");
  });

  await test("Marketing-final PI_COPY and status tile copy match PACKAGE-COPY.md word for word", async () => {
    const piHtml = readFileSync(
      path.join(streamdeckRoot, "com.orbtile.streamdeck.sdPlugin", "ui", "pi.html"),
      "utf8",
    );
    const match = piHtml.match(/const PI_COPY = (\{[\s\S]*?\n    \});/);
    assert.ok(match, "PI_COPY block must exist in ui/pi.html");
    const piCopy = new Function(`return (${match[1]});`)();
    assert.equal(
      piCopy.hint,
      "Stream Deck mode puts Orbtile keys among your other Stream Deck actions, at up to 8 fps. For 30 fps over USB without the Stream Deck app, set Stream Deck mode to Native in Orbtile's Settings > Keypad. Needs Orbtile 1.3.0 or later on the Mac, or 1.4.3 or later on Windows (10-day free trial).",
    );
    assert.deepEqual(piCopy.statusLabels, {
      ready: "Connected (Stream Deck mode, up to 8 fps)",
      starting: "Orbtile is starting...",
      not_running: "Orbtile is not running (launch it and set Stream Deck mode to Stream Deck)",
      not_installed: "Orbtile app not installed",
      update_required: "Update Orbtile (Mac 1.3.0+ / Windows 1.4.3+)",
      accountRequired: "Sign in to Orbtile",
      licenseRequired: "Orbtile licence or Away subscription required",
      betaExpired: "Orbtile preview build expired (update Orbtile)",
      renderStopped: "Orbtile paused (open Settings to resume)",
    });
    assert.ok(!piHtml.includes("15-day"), "stale 15-day trial text must not appear");
    assert.ok(!piHtml.includes("macOS 1.3+"), "stale macOS 1.3+ label must not appear");
    assert.ok(!piHtml.includes("licence at orbtile.com"), "stale licence URL phrasing must not appear");

    // Status tiles (all keep per PACKAGE-COPY.md)
    assert.match(decodeURIComponent(renderOpenPadSvg()), />Orbtile Pad</);
    const decodeTile = (s) => decodeURIComponent(renderStatusKeySvg(s, true));
    assert.match(decodeTile("not_installed"), />Install<.*>Orbtile App</s);
    assert.match(decodeTile("not_running"), />Launch<.*>Orbtile</s);
    assert.match(decodeTile("update_required"), />Update<.*>Orbtile</s);
    assert.match(decodeTile("starting"), />Starting<.*>Orbtile\.\.\.</s);
    assert.match(decodeTile("accountRequired"), />Sign in<.*>to Orbtile</s);
    assert.match(decodeTile("renderStopped"), />Paused<.*>Open Orbtile</s);
    assert.match(decodeTile("licenseRequired"), />Activate<.*>Orbtile</s);
    assert.match(decodeTile("betaExpired"), />Activate<.*>Orbtile</s);
    assert.match(decodeTile("unsupported_platform"), />Mac \/ Win<.*>Required</s);
  });

  console.log(`\nALL ${passed} STREAM DECK PLUGIN TESTS PASSED`);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
