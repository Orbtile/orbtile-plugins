import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  OrbtileDesktopClient,
  parseEndpointConfig,
} from "../src/desktop-client.ts";
import { MockOrbtileDesktop } from "../src/mock-desktop.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const paneRoot = path.resolve(__dirname, "..");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "orbtile-pane-test-"));

try {
  await test("parseEndpointConfig validates schema and rejects non-loopback HTTP URLs", async () => {
    assert.equal(parseEndpointConfig("not-json"), null);
    assert.equal(
      parseEndpointConfig(
        JSON.stringify({ v: 1, transport: "http", url: "http://example.com:8080", token: "test-token-value" }),
      ),
      null,
    );
    assert.equal(
      parseEndpointConfig(
        JSON.stringify({ v: 1, transport: "http", url: "http://192.0.2.50:8080", token: "test-token-value" }),
      ),
      null,
    );
    assert.equal(
      parseEndpointConfig(
        JSON.stringify({ v: 1, transport: "http", url: "https://127.0.0.1:8080", token: "test-token-value" }),
      ),
      null,
    );
    const okHttp = parseEndpointConfig(
      JSON.stringify({ v: 1, transport: "http", url: "http://127.0.0.1:51234", token: "test-token-value" }),
    );
    assert.equal(okHttp?.transport, "http");
    const okUnix = parseEndpointConfig(
      JSON.stringify({ v: 1, transport: "unix", path: "/tmp/pane.sock", token: "test-token-value" }),
    );
    assert.equal(okUnix?.transport, "unix");
  });

  await test("non-live states: unsupported_platform, not_installed, not_running, stale socket", async () => {
    const linuxClient = new OrbtileDesktopClient({
      platform: "linux",
      env: {},
      homedir: tmpRoot,
    });
    const linuxRes = await linuxClient.pollState({ timeoutMs: 0 });
    assert.equal(linuxRes.status, "unsupported_platform");
    assert.equal(linuxRes.downloadUrl, undefined);

    const missingEndpoint = path.join(tmpRoot, "missing-endpoint.json");
    const notInstalledClient = new OrbtileDesktopClient({
      platform: "darwin",
      env: { ORBTILE_PANE_ENDPOINT: missingEndpoint, ORBTILE_FORCE_INSTALLED: "0" },
      homedir: tmpRoot,
    });
    const niRes = await notInstalledClient.pollState({ timeoutMs: 0 });
    assert.equal(niRes.status, "not_installed");
    assert.equal(niRes.downloadUrl, "https://orbtile.com/download");

    const staleEndpoint = path.join(tmpRoot, "stale-endpoint.json");
    writeFileSync(
      staleEndpoint,
      JSON.stringify({
        v: 1,
        transport: "unix",
        path: path.join(tmpRoot, "nonexistent.sock"),
        token: "test-stale-token",
      }),
    );
    const notRunningClient = new OrbtileDesktopClient({
      platform: "darwin",
      env: {
        ORBTILE_PANE_ENDPOINT: staleEndpoint,
        ORBTILE_FORCE_INSTALLED: "1",
        ORBTILE_FORCE_VERSION: "1.2.0",
      },
      homedir: tmpRoot,
    });
    const nrRes = await notRunningClient.pollState({ timeoutMs: 0 });
    assert.equal(nrRes.status, "not_running");

    const oldVersionClient = new OrbtileDesktopClient({
      platform: "darwin",
      env: {
        ORBTILE_PANE_ENDPOINT: missingEndpoint,
        ORBTILE_FORCE_INSTALLED: "1",
        ORBTILE_FORCE_VERSION: "1.1.0",
      },
      homedir: tmpRoot,
    });
    const updRes = await oldVersionClient.pollState({ timeoutMs: 0 });
    assert.equal(updRes.status, "update_required");
    assert.equal(updRes.downloadUrl, "https://orbtile.com/download");
    assert.match(updRes.message ?? "", /1\.2\.0/);

    const winOldClient = new OrbtileDesktopClient({
      platform: "win32",
      env: {
        ORBTILE_PANE_ENDPOINT: missingEndpoint,
        ORBTILE_FORCE_INSTALLED: "1",
        ORBTILE_FORCE_VERSION: "1.4.1+8858c8b6",
      },
      homedir: tmpRoot,
    });
    const winUpdRes = await winOldClient.pollState({ timeoutMs: 0 });
    assert.equal(winUpdRes.status, "update_required");
    assert.match(winUpdRes.message ?? "", /1\.4\.2/);

    const winOkClient = new OrbtileDesktopClient({
      platform: "win32",
      env: {
        ORBTILE_PANE_ENDPOINT: missingEndpoint,
        ORBTILE_FORCE_INSTALLED: "1",
        ORBTILE_FORCE_VERSION: "1.4.2",
      },
      homedir: tmpRoot,
    });
    const winNrRes = await winOkClient.pollState({ timeoutMs: 0 });
    assert.equal(winNrRes.status, "not_running");
  });

  await test("Unix socket transport + 0600 endpoint file + Bearer 401 rejection", async () => {
    const epFile = path.join(tmpRoot, "unix-test", "pane-endpoint.json");
    const mock = new MockOrbtileDesktop({
      transport: "unix",
      endpointFile: epFile,
    });
    const cfg = await mock.start();
    try {
      assert.equal(cfg.transport, "unix");
      const mode = statSync(epFile).mode & 0o777;
      assert.equal(mode, 0o600);

      // Direct unauthenticated request MUST return 401.
      const unauthStatus = await new Promise((resolve, reject) => {
        const req = http.request(
          { socketPath: cfg.path, path: "/v1/pane/state?afterSeq=0&timeoutMs=0", method: "GET" },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(unauthStatus, 401);

      const client = new OrbtileDesktopClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT: epFile, ORBTILE_FORCE_INSTALLED: "1" },
      });
      const first = await client.pollState({ afterSeq: 0, timeoutMs: 0, formFactor: "portrait" });
      assert.equal(first.status, "ready");
      assert.equal(first.layout?.formFactor, "portrait");
      assert.equal(Object.keys(first.tiles ?? {}).length, 9);

      // Long-poll waits and receives delta frame when input triggers update.
      const pollPromise = client.pollState({
        afterSeq: first.seq,
        timeoutMs: 3000,
        formFactor: "portrait",
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(mock.subscriberCount, 1);

      const inputRes = await client.sendInput({
        epoch: first.epoch,
        kind: "key",
        key: 8,
        event: "tap",
      });
      assert.equal(inputRes.ok, true);

      const delta = await pollPromise;
      assert.equal(delta.status, "ready");
      assert.equal(delta.seq, first.seq + 1);
      assert.deepEqual(Object.keys(delta.tiles ?? {}), ["8"]);
      assert.equal(mock.subscriberCount, 0);
    } finally {
      await mock.stop();
    }
  });

  await test("Windows 127.0.0.1 HTTP loopback transport + licenseRequired 403 gate", async () => {
    const epFile = path.join(tmpRoot, "http-test", "pane-endpoint.json");
    const mock = new MockOrbtileDesktop({
      transport: "http",
      endpointFile: epFile,
      hostState: "licenseRequired",
    });
    const cfg = await mock.start();
    try {
      assert.equal(cfg.transport, "http");
      assert.ok(cfg.url.startsWith("http://127.0.0.1:"));

      const client = new OrbtileDesktopClient({
        platform: "win32",
        env: { ORBTILE_PANE_ENDPOINT: epFile, ORBTILE_FORCE_INSTALLED: "1" },
      });
      const gated = await client.pollState({ afterSeq: 0, timeoutMs: 0, formFactor: "landscape" });
      assert.equal(gated.status, "licenseRequired");
      assert.deepEqual(gated.tiles, {});

      const rejected = await client.sendInput({
        epoch: gated.epoch,
        kind: "key",
        key: 0,
        event: "tap",
      });
      assert.equal(rejected.ok, false);
      assert.equal(rejected.status, 403);
      assert.equal(rejected.hostState, "licenseRequired");

      // Check betaExpired hostState propagation on 403
      mock.setHostState("betaExpired");
      const betaRejected = await client.sendInput({
        epoch: gated.epoch,
        kind: "key",
        key: 0,
        event: "tap",
      });
      assert.equal(betaRejected.ok, false);
      assert.equal(betaRejected.status, 403);
      assert.equal(betaRejected.hostState, "betaExpired");

      // Activate licence -> streams landscape layout cleanly.
      mock.setHostState("ready");
      const live = await client.pollState({ afterSeq: 0, timeoutMs: 0, formFactor: "landscape" });
      assert.equal(live.status, "ready");
      assert.equal(live.layout?.formFactor, "landscape");
      assert.equal(live.layout?.columns, 4);
      assert.equal(Object.keys(live.tiles ?? {}).length, 9);
    } finally {
      await mock.stop();
    }
  });

  await test("Standalone zero-node_modules dist/server.mjs end-to-end MCP App flow", async () => {
    const standaloneDir = path.join(tmpRoot, "standalone-dist");
    const epFile = path.join(tmpRoot, "e2e", "pane-endpoint.json");
    const mock = new MockOrbtileDesktop({
      transport: "unix",
      endpointFile: epFile,
    });
    await mock.start();

    // Copy ONLY server.mjs + pane.html into an isolated dir with NO node_modules!
    const distDir = path.join(paneRoot, "dist");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(standaloneDir, { recursive: true });
    copyFileSync(path.join(distDir, "server.mjs"), path.join(standaloneDir, "server.mjs"));
    copyFileSync(path.join(distDir, "pane.html"), path.join(standaloneDir, "pane.html"));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(standaloneDir, "server.mjs")],
      env: {
        ...process.env,
        ORBTILE_PANE_ENDPOINT: epFile,
        ORBTILE_FORCE_INSTALLED: "1",
      },
    });

    const mcpClient = new Client({ name: "orbtile-test-host", version: "1.0.0" });
    await mcpClient.connect(transport);

    try {
      // 1. Verify tools & metadata (Antigravity + OpenAI/Codex + ZCode + ext-apps visibility)
      const tools = await mcpClient.listTools();
      const byName = Object.fromEntries(tools.tools.map((t) => [t.name, t]));
      assert.deepEqual(
        Object.keys(byName).sort(),
        [
          "open_orbtile",
          "orbtile_pane_action",
          "orbtile_pane_input",
          "orbtile_pane_poll",
          "orbtile_pane_visibility",
        ],
      );
      const openTool = byName.open_orbtile;
      assert.equal(openTool._meta?.ui?.resourceUri, "ui://orbtile/pane.html");
      assert.equal(openTool._meta?.ui?.surface, "orbtile");
      assert.equal(openTool._meta?.["com.google.antigravity/ui"]?.entrypoints?.length, 2);
      assert.deepEqual(openTool._meta?.["openai/ui"]?.entrypoints, [
        { type: "thread" },
        { type: "global" },
      ]);
      assert.deepEqual(byName.orbtile_pane_poll._meta?.ui?.visibility, ["app"]);
      assert.deepEqual(byName.orbtile_pane_input._meta?.ui?.visibility, ["app"]);
      assert.deepEqual(byName.orbtile_pane_action._meta?.ui?.visibility, ["app"]);
      assert.deepEqual(byName.orbtile_pane_visibility._meta?.ui?.visibility, ["app"]);

      // 2. Verify resource HTML, preferredDisplayMode, & strict CSP (zero external script/link tags)
      const res = await mcpClient.readResource({ uri: "ui://orbtile/pane.html" });
      assert.equal(res.contents[0].mimeType, "text/html;profile=mcp-app");
      assert.equal(res.contents[0]._meta?.ui?.preferredDisplayMode, "fullscreen");
      const html = res.contents[0].text;
      assert.ok(html.includes("<title>Orbtile</title>"));
      assert.equal(/<script[^>]+src=/i.test(html), false);
      assert.equal(/<link[^>]+href=/i.test(html), false);
      assert.deepEqual(res.contents[0]._meta?.ui?.csp?.connectDomains, []);
      assert.deepEqual(res.contents[0]._meta?.ui?.csp?.resourceDomains, []);

      // 3. Call open_orbtile -> immediate grid frame + CLI text fallback
      const openRes = await mcpClient.callTool({
        name: "open_orbtile",
        arguments: { formFactor: "portrait" },
      });
      assert.ok(openRes.content[0].text.includes("Orbtile is running"));
      const initial = openRes.structuredContent;
      assert.equal(initial.status, "ready");
      assert.equal(initial.mode, "grid");
      assert.equal(Object.keys(initial.tiles).length, 9);

      // 4. Tap key 0 -> enters focus mode with focusCanvas + focusHitboxes
      const tapRes = await mcpClient.callTool({
        name: "orbtile_pane_input",
        arguments: { epoch: initial.epoch, kind: "key", key: 0, event: "tap" },
      });
      assert.equal(tapRes.structuredContent.ok, true);

      const focusState = (
        await mcpClient.callTool({
          name: "orbtile_pane_poll",
          arguments: { afterSeq: initial.seq, timeoutMs: 1000, formFactor: "portrait" },
        })
      ).structuredContent;
      assert.equal(focusState.mode, "focus");
      assert.ok(focusState.focusCanvas?.b64?.length > 100);
      assert.equal(focusState.focusHitboxes.length, 2);

      // 5. focusTap on Approve hitbox -> returns to grid
      await mcpClient.callTool({
        name: "orbtile_pane_input",
        arguments: { epoch: focusState.epoch, kind: "focusTap", x: 0.25, y: 0.85 },
      });
      const afterApprove = (
        await mcpClient.callTool({
          name: "orbtile_pane_poll",
          arguments: { afterSeq: focusState.seq, timeoutMs: 1000, formFactor: "portrait" },
        })
      ).structuredContent;
      assert.equal(afterApprove.mode, "grid");

      // 6. pageNext -> page 1 + clearedTiles [2,3,4,5,6,7]
      await mcpClient.callTool({
        name: "orbtile_pane_input",
        arguments: { epoch: afterApprove.epoch, kind: "pageNext" },
      });
      const page2 = (
        await mcpClient.callTool({
          name: "orbtile_pane_poll",
          arguments: { afterSeq: afterApprove.seq, timeoutMs: 1000, formFactor: "portrait" },
        })
      ).structuredContent;
      assert.equal(page2.page, 1);
      assert.deepEqual(page2.clearedTiles, [2, 3, 4, 5, 6, 7]);
      assert.deepEqual(Object.keys(page2.tiles).sort(), ["0", "1", "8"]);

      // 7. longPress on key 0 -> delta update of [0, 8]
      await mcpClient.callTool({
        name: "orbtile_pane_input",
        arguments: { epoch: page2.epoch, kind: "key", key: 0, event: "longPress" },
      });
      const afterLong = (
        await mcpClient.callTool({
          name: "orbtile_pane_poll",
          arguments: { afterSeq: page2.seq, timeoutMs: 1000, formFactor: "portrait" },
        })
      ).structuredContent;
      assert.deepEqual(Object.keys(afterLong.tiles).sort(), ["0", "8"]);

      // 8. Mismatched epoch -> 409 stale_epoch
      const staleRes = await mcpClient.callTool({
        name: "orbtile_pane_input",
        arguments: { epoch: page2.epoch + 99, kind: "pagePrev" },
      });
      assert.equal(staleRes.structuredContent.ok, false);
      assert.equal(staleRes.structuredContent.status, 409);

      // 9. pagePrev -> back to page 0
      await mcpClient.callTool({
        name: "orbtile_pane_input",
        arguments: { epoch: afterLong.epoch, kind: "pagePrev" },
      });
      const page1 = (
        await mcpClient.callTool({
          name: "orbtile_pane_poll",
          arguments: { afterSeq: afterLong.seq, timeoutMs: 1000, formFactor: "portrait" },
        })
      ).structuredContent;
      assert.equal(page1.page, 0);
      assert.equal(Object.keys(page1.tiles).length, 9);
    } finally {
      await mcpClient.close();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(mock.subscriberCount, 0);
      await mock.stop();
    }
  });

  await test("Focus-mode delta omitting focusCanvas preserves undefined rather than coercing to null", async () => {
    const epFile = path.join(tmpRoot, "focus-delta", "pane-endpoint.json");
    const sockPath = path.join(tmpRoot, "focus-delta.sock");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.dirname(epFile), { recursive: true });
    const srv = http.createServer((req, res) => {
      if (req.url?.startsWith("/v1/pane/state")) {
        // Matches PaneEndpointServer.swift:666 when mode=="focus" and canvas unchanged
        const payload = {
          v: 1,
          hostState: "ready",
          seq: 12,
          epoch: 4,
          mode: "focus",
          page: 0,
          pageCount: 1,
          takeoverActive: true,
          tiles: {},
          clearedTiles: [],
          rects: [{ id: "allow-5", x: 0.5, y: 0.7, w: 0.25, h: 0.2, action: "hold", label: "Allow" }],
        };
        const body = JSON.stringify(payload);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => srv.listen(sockPath, resolve));
    writeFileSync(
      epFile,
      JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "test-token-value" }),
      { mode: 0o600 },
    );
    try {
      const client = new OrbtileDesktopClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT: epFile, ORBTILE_FORCE_INSTALLED: "1" },
      });
      const res = await client.pollState({ afterSeq: 11, timeoutMs: 0, formFactor: "portrait" });
      assert.equal(res.status, "ready");
      assert.equal(res.mode, "focus");
      assert.equal("focusCanvas" in res && res.focusCanvas === null, false);
      assert.equal(res.focusCanvas, undefined);
      assert.equal(res.focusHitboxes?.length, 1);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  await test("Pane always polls with formFactor=auto and preserves desktop-chosen layout", async () => {
    const uiSource = readFileSync(path.join(paneRoot, "src", "ui.ts"), "utf8");
    assert.equal(uiSource.includes("ResizeObserver"), false);
    assert.equal(uiSource.includes("computeFormFactor"), false);
    assert.equal(uiSource.includes("desiredFormFactor"), false);

    const html = readFileSync(path.join(paneRoot, "dist", "pane.html"), "utf8");
    assert.match(html, /formFactor\s*:\s*["']auto["']/);

    for (const desktopFactor of ["keypad", "portrait", "landscape", "list"]) {
      const epFile = path.join(tmpRoot, `ff-${desktopFactor}`, "pane-endpoint.json");
      const sockPath = path.join(tmpRoot, `ff-${desktopFactor}.sock`);
      const { mkdirSync } = await import("node:fs");
      mkdirSync(path.dirname(epFile), { recursive: true });
      let seenFormFactor = "";
      const srv = http.createServer((req, res) => {
        if (req.url?.startsWith("/v1/pane/state")) {
          const parsed = new URL(req.url, "http://localhost");
          seenFormFactor = parsed.searchParams.get("formFactor") ?? "";
          const layoutSpecs = {
            keypad: { columns: 3, tileWidth: 192, tileHeight: 104, hubWidth: 192, hubHeight: 104 },
            portrait: { columns: 2, tileWidth: 192, tileHeight: 104, hubWidth: 390, hubHeight: 64 },
            landscape: { columns: 4, tileWidth: 142.5, tileHeight: 128, hubWidth: 588, hubHeight: 64 },
            list: { columns: 1, tileWidth: 390, tileHeight: 60, hubWidth: 390, hubHeight: 64 },
          };
          const spec = layoutSpecs[desktopFactor];
          const payload = {
            v: 1,
            hostState: "ready",
            seq: 1,
            epoch: 1,
            mode: "grid",
            page: 0,
            pageCount: 1,
            takeoverActive: false,
            layout: {
              formFactor: desktopFactor,
              ...spec,
              gap: 6,
              backingScale: 2,
              focusCanvasWidth: 588,
              focusCanvasHeight: 332,
            },
            tiles: {},
            clearedTiles: [],
          };
          const body = JSON.stringify(payload);
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
          res.end(body);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((resolve) => srv.listen(sockPath, resolve));
      writeFileSync(
        epFile,
        JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "test-token-value" }),
        { mode: 0o600 },
      );
      try {
        const client = new OrbtileDesktopClient({
          platform: "darwin",
          env: { ORBTILE_PANE_ENDPOINT: epFile, ORBTILE_FORCE_INSTALLED: "1" },
        });
        const res = await client.pollState({ afterSeq: 0, timeoutMs: 0 });
        assert.equal(seenFormFactor, "auto");
        assert.equal(res.status, "ready");
        assert.equal(res.layout?.formFactor, desktopFactor);
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    }
  });

  await test("MCP server enforces formFactor=auto even if caller passes landscape", async () => {
    const standaloneDir = path.join(tmpRoot, "standalone-ff-auto");
    const epFile = path.join(tmpRoot, "ff-server", "pane-endpoint.json");
    const sockPath = path.join(tmpRoot, "ff-server.sock");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.dirname(epFile), { recursive: true });
    mkdirSync(standaloneDir, { recursive: true });
    const distDir = path.join(paneRoot, "dist");
    copyFileSync(path.join(distDir, "server.mjs"), path.join(standaloneDir, "server.mjs"));
    copyFileSync(path.join(distDir, "pane.html"), path.join(standaloneDir, "pane.html"));

    const seenFactors = [];
    const srv = http.createServer((req, res) => {
      if (req.url?.startsWith("/v1/pane/state")) {
        const parsed = new URL(req.url, "http://localhost");
        seenFactors.push(parsed.searchParams.get("formFactor") ?? "");
        const body = JSON.stringify({
          v: 1,
          hostState: "ready",
          seq: 1,
          epoch: 1,
          mode: "grid",
          page: 0,
          pageCount: 1,
          takeoverActive: false,
          layout: {
            formFactor: "keypad",
            columns: 3,
            tileWidth: 192,
            tileHeight: 104,
            hubWidth: 192,
            hubHeight: 104,
            gap: 6,
            backingScale: 2,
            focusCanvasWidth: 588,
            focusCanvasHeight: 324,
          },
          tiles: {},
          clearedTiles: [],
        });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (req.url === "/v1/pane/unsubscribe") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => srv.listen(sockPath, resolve));
    writeFileSync(
      epFile,
      JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "test-token-value" }),
      { mode: 0o600 },
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(standaloneDir, "server.mjs")],
      env: {
        ...process.env,
        ORBTILE_PANE_ENDPOINT: epFile,
        ORBTILE_FORCE_INSTALLED: "1",
      },
    });
    const mcpClient = new Client({ name: "orbtile-ff-test", version: "1.0.0" });
    await mcpClient.connect(transport);
    try {
      const r1 = (
        await mcpClient.callTool({
          name: "open_orbtile",
          arguments: { formFactor: "landscape" },
        })
      ).structuredContent;
      const r2 = (
        await mcpClient.callTool({
          name: "orbtile_pane_poll",
          arguments: { afterSeq: 0, timeoutMs: 0, formFactor: "landscape" },
        })
      ).structuredContent;
      assert.equal(r1.layout?.formFactor, "keypad");
      assert.equal(r2.layout?.formFactor, "keypad");
      assert.deepEqual(seenFactors, ["auto", "auto"]);

      const tools = await mcpClient.listTools();
      const actionTool = tools.tools.find((t) => t.name === "orbtile_pane_action");
      assert.ok(actionTool, "orbtile_pane_action tool missing");
      const actionEnum = actionTool.inputSchema?.properties?.action?.enum;
      assert.deepEqual(
        [...actionEnum].sort(),
        [
          "launch",
          "menu",
          "overlay",
          "release",
          "settings",
          "settingsCheckSetup",
          "settingsKeypad",
          "settingsPhone",
        ],
      );
    } finally {
      await mcpClient.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  await test("OrbtileDesktopClient forwards keypadConnected, phoneEnabled, phoneConnected, and phoneCount", async () => {
    const epFile = path.join(tmpRoot, "device-fields", "pane-endpoint.json");
    const sockPath = path.join(tmpRoot, "device-fields.sock");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.dirname(epFile), { recursive: true });
    let reqCount = 0;
    const srv = http.createServer((req, res) => {
      if (req.url?.startsWith("/v1/pane/state")) {
        reqCount += 1;
        const body = JSON.stringify(
          reqCount === 1
            ? {
                v: 1,
                hostState: "ready",
                seq: 5,
                epoch: 2,
                mode: "grid",
                page: 0,
                pageCount: 1,
                takeoverActive: true,
                keypadConnected: true,
                keypadReleased: false,
                phoneEnabled: true,
                phoneConnected: true,
                phoneCount: 2,
                checkSetupStatus: "ok",
                tiles: {},
                clearedTiles: [],
              }
            : {
                v: 1,
                hostState: "ready",
                seq: 6,
                epoch: 2,
                mode: "grid",
                page: 0,
                pageCount: 1,
                takeoverActive: false,
                keypadConnected: true,
                keypadReleased: true,
                phoneEnabled: false,
                phoneConnected: false,
                phoneCount: 0,
                checkSetupStatus: "warning",
                tiles: {},
                clearedTiles: [],
              },
        );
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => srv.listen(sockPath, resolve));
    writeFileSync(
      epFile,
      JSON.stringify({ v: 1, transport: "unix", path: sockPath, token: "test-token-value" }),
      { mode: 0o600 },
    );
    try {
      const client = new OrbtileDesktopClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT: epFile, ORBTILE_FORCE_INSTALLED: "1" },
      });
      const res1 = await client.pollState({ afterSeq: 0, timeoutMs: 0 });
      assert.equal(res1.status, "ready");
      assert.equal(res1.keypadConnected, true);
      assert.equal(res1.keypadReleased, false);
      assert.equal(res1.phoneEnabled, true);
      assert.equal(res1.phoneConnected, true);
      assert.equal(res1.phoneCount, 2);
      assert.equal(res1.checkSetupStatus, "ok");

      const res2 = await client.pollState({ afterSeq: 5, timeoutMs: 0 });
      assert.equal(res2.status, "ready");
      assert.equal(res2.keypadConnected, true);
      assert.equal(res2.keypadReleased, true);
      assert.equal(res2.phoneEnabled, false);
      assert.equal(res2.phoneConnected, false);
      assert.equal(res2.phoneCount, 0);
      assert.equal(res2.checkSetupStatus, "warning");
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  await test("openSettings input targets keypad/phone on endpoint and via MCP tool", async () => {
    const epFile = path.join(tmpRoot, "open-settings", "pane-endpoint.json");
    const mock = new MockOrbtileDesktop({
      transport: "unix",
      endpointFile: epFile,
    });
    await mock.start();
    const standaloneDir = path.join(tmpRoot, "standalone-open-settings");
    const distDir = path.join(paneRoot, "dist");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(standaloneDir, { recursive: true });
    copyFileSync(path.join(distDir, "server.mjs"), path.join(standaloneDir, "server.mjs"));
    copyFileSync(path.join(distDir, "pane.html"), path.join(standaloneDir, "pane.html"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(standaloneDir, "server.mjs")],
      env: {
        ...process.env,
        ORBTILE_PANE_ENDPOINT: epFile,
        ORBTILE_FORCE_INSTALLED: "1",
      },
    });
    const mcpClient = new Client({ name: "test-settings-target", version: "1.0.0" });
    try {
      const desktopClient = new OrbtileDesktopClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT: epFile, ORBTILE_FORCE_INSTALLED: "1" },
      });
      const r1 = await desktopClient.sendInput({
        epoch: mock.epoch,
        kind: "openSettings",
        target: "keypad",
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.status, 200);
      assert.equal(mock.lastEvent, "openSettings:keypad");

      await mcpClient.connect(transport);
      const r2 = await mcpClient.callTool({
        name: "orbtile_pane_input",
        arguments: { epoch: mock.epoch, kind: "openSettings", target: "phone" },
      });
      assert.equal(r2.structuredContent?.ok, true);
      assert.equal(r2.structuredContent?.status, 200);
      assert.equal(mock.lastEvent, "openSettings:phone");

      const r3 = await mcpClient.callTool({
        name: "orbtile_pane_input",
        arguments: { epoch: mock.epoch, kind: "openSettings", target: "checkSetup" },
      });
      assert.equal(r3.structuredContent?.ok, true);
      assert.equal(r3.structuredContent?.status, 200);
      assert.equal(mock.lastEvent, "openSettings:checkSetup");
    } finally {
      await mcpClient.close();
      await mock.stop();
    }
  });

  await test("Built pane.html bundles desktop-matched PagerBar controls with strict CSP", async () => {
    const html = readFileSync(path.join(paneRoot, "dist", "pane.html"), "utf8");
    const serverJs = readFileSync(path.join(paneRoot, "dist", "server.mjs"), "utf8");
    for (const marker of [
      ".pager-bar",
      ".pager-nav",
      ".pager-minimap",
      ".pager-device",
      ".half-keypad",
      ".half-phone",
      ".half-check-setup",
      ".is-released",
      ".is-warning",
      ".is-disabled",
      "#231d0b",
      "#a68222",
      "#f2c94c",
      ".pager-more",
      ".pager-menu",
      ".grid-list",
      ".ff-list",
      "Keypad released, open keypad settings",
      "Keypad not connected, open keypad settings",
      "Phone not connected, open phone settings",
      "Phone pad disabled, open phone settings",
      "Setup OK, open Check setup",
      "Setup needs a look, open Check setup",
      "Setup problem found, open Check setup",
      "openSettings",
      "checkSetup",
      "settingsKeypad",
      "settingsPhone",
      "settingsCheckSetup",
      "Release keypad",
      "Take over keypad",
      "Open Orbtile panel",
    ]) {
      assert.ok(html.includes(marker), `pane.html missing ${marker}`);
    }
    assert.ok(serverJs.includes("orbtile://settings/check-setup"), "server.mjs missing check-setup URL");
    assert.ok(html.includes("availableDisplayModes"), "pane.html missing availableDisplayModes");
    assert.ok(html.includes("orbtile_pane_visibility"), "pane.html missing visibility reporting");
    assert.equal(/<script[^>]+src=/i.test(html), false);
    assert.equal(/<link[^>]+href=/i.test(html), false);
  });

  await test("Visibility reporting + Origin header 403 rejection", async () => {
    const epFile = path.join(tmpRoot, "vis-test", "pane-endpoint.json");
    const mock = new MockOrbtileDesktop({
      transport: "unix",
      endpointFile: epFile,
    });
    const cfg = await mock.start();
    try {
      // Origin header MUST be rejected with 403 even with a valid bearer token.
      const originStatus = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            socketPath: cfg.path,
            path: "/v1/pane/state?afterSeq=0&timeoutMs=0",
            method: "GET",
            headers: {
              Authorization: `Bearer ${cfg.token}`,
              Origin: "https://evil.example",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(originStatus, 403);

      const client = new OrbtileDesktopClient({
        platform: "darwin",
        env: { ORBTILE_PANE_ENDPOINT: epFile, ORBTILE_FORCE_INSTALLED: "1" },
      });
      assert.equal(await client.setVisibility(false), true);
      assert.deepEqual(mock.lastVisibility, { visible: false, fps: undefined });
      assert.equal(await client.setVisibility(true, 30), true);
      assert.deepEqual(mock.lastVisibility, { visible: true, fps: 30 });
    } finally {
      await mock.stop();
    }
  });

  await test("All 4 host plugin manifests and synced dist bundles are valid", async () => {
    const repoRoot = path.resolve(paneRoot, "..");
    const builtHtml = readFileSync(path.join(paneRoot, "dist", "pane.html"), "utf8");
    const builtServer = readFileSync(path.join(paneRoot, "dist", "server.mjs"), "utf8");
    for (const host of ["antigravity", "zcode", "claude", "codex"]) {
      const hostDist = path.join(repoRoot, host, "orbtile", "dist");
      assert.equal(readFileSync(path.join(hostDist, "pane.html"), "utf8"), builtHtml, `${host} pane.html out of sync`);
      assert.equal(readFileSync(path.join(hostDist, "server.mjs"), "utf8"), builtServer, `${host} server.mjs out of sync`);
    }
    const agyManifest = JSON.parse(readFileSync(path.join(repoRoot, "antigravity", "orbtile", "plugin.json"), "utf8"));
    assert.equal(agyManifest.name, "orbtile");
    assert.equal(agyManifest.suggestedPrompts.length, 3);

    const zcodeManifest = JSON.parse(
      readFileSync(path.join(repoRoot, "zcode", "orbtile", ".zcode-plugin", "plugin.json"), "utf8"),
    );
    assert.equal(zcodeManifest.ui.surfaces[0].id, "orbtile");
    assert.equal(zcodeManifest.ui.surfaces[0].resourceUri, "ui://orbtile/pane.html");

    const codexPortable = JSON.parse(readFileSync(path.join(repoRoot, "codex", "orbtile", "plugin.json"), "utf8"));
    assert.equal(codexPortable.extensions["com.openai"].requires_local_executor, true);
    const codexMcp = JSON.parse(readFileSync(path.join(repoRoot, "codex", "orbtile", "mcp.json"), "utf8"));
    assert.equal(codexMcp.mcpServers.orbtile.type, "stdio");

    const claudeMcpb = JSON.parse(readFileSync(path.join(repoRoot, "claude", "orbtile", "manifest.json"), "utf8"));
    assert.equal(claudeMcpb.manifest_version, "0.3");
    assert.equal(claudeMcpb.server.entry_point, "dist/server.mjs");
  });

  console.log(`\nALL ${passed} PANE TESTS PASSED`);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
