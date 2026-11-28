import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MAIN = path.join(
  REPO_ROOT,
  'antigravity',
  'orbtile-control-link',
  'sidecars',
  'control-link',
  'main.mjs'
);
const BRIDGE_JS_PATH = path.join(
  REPO_ROOT,
  'antigravity',
  'orbtile-control-link',
  'sidecars',
  'control-link',
  'bridge.js'
);
const MAIN_PATH = path.resolve(process.env.CONTROL_LINK_MAIN || DEFAULT_MAIN);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function requestRaw({ host = '127.0.0.1', port, method = 'GET', reqPath = '/', headers = {}, body = '', timeoutMs = 4000, signal }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: reqPath, headers, timeout: timeoutMs, signal }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`request timeout ${method} ${reqPath}`)));
    if (body) req.write(body);
    req.end();
  });
}

async function waitForEndpoint(endpointPath, child, stderrRef) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Sidecar exited prematurely (${child.exitCode}): ${stderrRef.text}`);
    }
    if (fs.existsSync(endpointPath)) {
      const raw = fs.readFileSync(endpointPath, 'utf8');
      if (raw.trim().length > 0) {
        return JSON.parse(raw);
      }
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for endpoint.json at ${endpointPath}. stderr: ${stderrRef.text}`);
}

async function startSidecar() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orbtile-cl-test-'));
  const homeDir = path.join(tempRoot, 'home');
  const dataDir = path.join(tempRoot, 'data');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const webPort = await getFreePort();
  const uiToken = 'u'.repeat(32);

  const stderrRef = { text: '' };
  const stdoutRef = { text: '' };
  const child = spawn(process.execPath, [MAIN_PATH], {
    env: {
      ...process.env,
      HOME: homeDir,
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(webPort),
      ANTIGRAVITY_SIDECAR_UI_TOKEN: uiToken,
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    stdoutRef.text += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderrRef.text += chunk.toString('utf8');
  });

  const endpointPath = path.join(dataDir, 'endpoint.json');
  const endpoint = await waitForEndpoint(endpointPath, child, stderrRef);

  async function stop(signal = 'SIGTERM') {
    if (child.exitCode === null) {
      child.kill(signal);
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  return {
    child,
    webPort,
    uiToken,
    dataDir,
    endpointPath,
    endpoint,
    stdoutRef,
    stderrRef,
    stop,
  };
}

function controlHeaders(ep, extra = {}) {
  const bearerValue = 'Bearer ' + ep.token;
  return {
    Host: `127.0.0.1:${ep.port}`,
    Authorization: bearerValue,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function startPoll({ webPort, uiToken, frameId, urlConversationId = '', autoAck = true, afterSeq = 0 }) {
  const ac = new AbortController();
  const qs = new URLSearchParams({
    frameId,
    afterSeq: String(afterSeq),
    hasFocus: '0',
    visibility: 'visible',
    urlConversationId,
  });
  const promise = (async () => {
    const res = await requestRaw({
      port: webPort,
      method: 'GET',
      reqPath: `/_bridge/poll?${qs.toString()}`,
      headers: { 'X-Sidecar-Token': uiToken },
      timeoutMs: 5000,
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    const msg = JSON.parse(res.body);
    if (autoAck && msg?.command?.requestId) {
      const ackRes = await requestRaw({
        port: webPort,
        method: 'POST',
        reqPath: '/_bridge/ack',
        headers: {
          'X-Sidecar-Token': uiToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requestId: msg.command.requestId,
          frameId,
          usedSidecarSdk: true,
          error: null,
          hasFocus: false,
          visibility: 'visible',
          urlConversationId,
        }),
      });
      assert.equal(ackRes.status, 200);
    }
    return msg;
  })();
  return {
    promise,
    close() {
      ac.abort();
      promise.catch(() => {});
    },
  };
}

async function waitUntilFrameRegistered(ep, frameId) {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const res = await requestRaw({
      port: ep.port,
      method: 'GET',
      reqPath: '/v1/status',
      headers: {
        Host: `127.0.0.1:${ep.port}`,
        Authorization: 'Bearer ' + ep.token,
      },
    });
    const statusBody = JSON.parse(res.body);
    const match = statusBody.activeFrames?.find((f) => f.frameId === frameId);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Frame ${frameId} did not register in time`);
}

test('(a) stale unmounted frame + live waiting frame -> single /v1/focus routes to live frame <200ms', async () => {
  const sidecar = await startSidecar();
  const polls = [];
  try {
    const targetCascade = '11111111-1111-4111-8111-111111111111';
    const otherCascade = '22222222-2222-4222-8222-222222222222';
    const warmupCascade = '33333333-3333-4333-8333-333333333333';

    // Put stale-frame into waiter===null state by completing one command and NOT opening another poll.
    const stalePoll = startPoll({
      webPort: sidecar.webPort,
      uiToken: sidecar.uiToken,
      frameId: 'stale-frame',
      urlConversationId: targetCascade,
      autoAck: true,
    });
    polls.push(stalePoll);
    await waitUntilFrameRegistered(sidecar.endpoint, 'stale-frame');

    const warmupRes = await requestRaw({
      port: sidecar.endpoint.port,
      method: 'POST',
      reqPath: '/v1/focus',
      headers: controlHeaders(sidecar.endpoint),
      body: JSON.stringify({ cascadeId: warmupCascade, mode: 'single', targetFrameId: 'stale-frame' }),
    });
    assert.equal(warmupRes.status, 200);
    await stalePoll.promise;

    // Now open a live waiting frame showing a different conversation.
    const livePoll = startPoll({
      webPort: sidecar.webPort,
      uiToken: sidecar.uiToken,
      frameId: 'live-frame',
      urlConversationId: otherCascade,
      autoAck: true,
    });
    polls.push(livePoll);
    await waitUntilFrameRegistered(sidecar.endpoint, 'live-frame');

    const t0 = performance.now();
    const focusRes = await requestRaw({
      port: sidecar.endpoint.port,
      method: 'POST',
      reqPath: '/v1/focus',
      headers: controlHeaders(sidecar.endpoint),
      body: JSON.stringify({ cascadeId: targetCascade, mode: 'single' }),
    });
    const elapsedMs = performance.now() - t0;

    assert.equal(focusRes.status, 200);
    const body = JSON.parse(focusRes.body);
    assert.equal(body.ok, true, `expected ok:true, got ${focusRes.body}`);
    assert.deepEqual(body.targetedFrameIds, ['live-frame']);
    assert.equal(body.acks.length, 1);
    assert.equal(body.acks[0].frameId, 'live-frame');
    assert.equal(body.acks[0].error, null);
    assert.ok(elapsedMs < 200, `expected <200ms latency, took ${elapsedMs.toFixed(1)}ms`);
    await livePoll.promise;
  } finally {
    for (const p of polls) p.close();
    await sidecar.stop();
  }
});

test('(b) POST /_bridge/bye evicts frame immediately and bridge.js wires pagehide + beforeunload once', async () => {
  const sidecar = await startSidecar();
  const polls = [];
  try {
    // 1) Server endpoint /_bridge/bye behavior
    const poll = startPoll({
      webPort: sidecar.webPort,
      uiToken: sidecar.uiToken,
      frameId: 'ephemeral-frame',
      urlConversationId: '44444444-4444-4444-8444-444444444444',
      autoAck: false,
    });
    polls.push(poll);
    await waitUntilFrameRegistered(sidecar.endpoint, 'ephemeral-frame');

    const unauthBye = await requestRaw({
      port: sidecar.webPort,
      method: 'POST',
      reqPath: '/_bridge/bye',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ frameId: 'ephemeral-frame' }),
    });
    assert.equal(unauthBye.status, 401);

    const byeRes = await requestRaw({
      port: sidecar.webPort,
      method: 'POST',
      reqPath: '/_bridge/bye',
      headers: {
        'X-Sidecar-Token': sidecar.uiToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ frameId: 'ephemeral-frame' }),
    });
    assert.equal(byeRes.status, 200, `expected 200 from /_bridge/bye, got ${byeRes.status}: ${byeRes.body}`);
    assert.deepEqual(JSON.parse(byeRes.body), { ok: true });

    const pollMsg = await poll.promise;
    assert.equal(pollMsg.bye, true);

    const statusRes = await requestRaw({
      port: sidecar.endpoint.port,
      method: 'GET',
      reqPath: '/v1/status',
      headers: {
        Host: `127.0.0.1:${sidecar.endpoint.port}`,
        Authorization: 'Bearer ' + sidecar.endpoint.token,
      },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = JSON.parse(statusRes.body);
    assert.deepEqual(statusJson.activeFrames, []);

    // 2) Client bridge.js fires /_bridge/bye once across pagehide + beforeunload with zero console calls
    const bridgeCode = fs.readFileSync(BRIDGE_JS_PATH, 'utf8');
    assert.equal(/console\s*\./.test(bridgeCode), false, 'bridge.js must not call console.*');

    const postMessageCalls = [];
    const ackPayloads = [];
    const listeners = {};
    const fetchCalls = [];
    const mockContext = {
      URLSearchParams,
      Headers,
      AbortController,
      crypto: { randomUUID: () => '99999999-9999-4999-8999-999999999999' },
      setTimeout: () => 0,
      document: {
        visibilityState: 'visible',
        hasFocus: () => false,
        addEventListener: (ev, fn) => {
          listeners[`doc:${ev}`] = fn;
        },
      },
      window: {
        location: { search: '?token=tok123&conversationId=' },
        parent: { postMessage: (...args) => postMessageCalls.push(args) },
        addEventListener: (ev, fn) => {
          listeners[`win:${ev}`] = fn;
        },
      },
      fetch: (url, opts) => {
        fetchCalls.push({ url, opts });
        if (url === '/_bridge/ack' && opts?.body) {
          ackPayloads.push(JSON.parse(opts.body));
        }
        return Promise.resolve({ ok: true, json: async () => ({ seq: 0, command: null }) });
      },
    };
    vm.runInNewContext(bridgeCode, mockContext);
    assert.equal(typeof listeners['win:pagehide'], 'function');
    assert.equal(typeof listeners['win:beforeunload'], 'function');

    listeners['win:pagehide']();
    listeners['win:beforeunload']();

    const byeCalls = fetchCalls.filter((c) => c.url === '/_bridge/bye');
    assert.equal(byeCalls.length, 1, `expected /_bridge/bye sent once, got ${byeCalls.length}`);
    assert.equal(byeCalls[0].opts.method, 'POST');
    assert.equal(byeCalls[0].opts.keepalive, true);
    assert.equal(byeCalls[0].opts.headers['X-Sidecar-Token'], 'tok123');
    assert.deepEqual(JSON.parse(byeCalls[0].opts.body), { frameId: '99999999-9999-4999-8999-999999999999' });

    // Missing window.sidecar.ui.toggleConversation fails closed with error ack and zero postMessage calls.
    let deliveredCommand = false;
    const sdkListeners = {};
    const sdkAcks = [];
    const sdkPostMessages = [];
    const missingSdkCtx = {
      URLSearchParams,
      Headers,
      AbortController,
      crypto: { randomUUID: () => '88888888-8888-4888-8888-888888888888' },
      setTimeout: (fn) => { fn(); return 0; },
      document: {
        visibilityState: 'visible',
        hasFocus: () => false,
        addEventListener: () => {},
      },
      window: {
        location: { search: '?token=tok123&conversationId=' },
        parent: { postMessage: (...args) => sdkPostMessages.push(args) },
        addEventListener: (ev, fn) => {
          sdkListeners[ev] = fn;
        },
      },
      fetch: (url, opts) => {
        if (url.startsWith('/_bridge/poll') && !deliveredCommand) {
          deliveredCommand = true;
          return Promise.resolve({
            ok: true,
            json: async () => ({
              seq: 1,
              command: { requestId: 'req-missing-sdk', cascadeId: '11111111-1111-4111-8111-111111111111' },
            }),
          });
        }
        if (url === '/_bridge/ack') {
          sdkAcks.push(JSON.parse(opts.body));
          sdkListeners.pagehide?.();
          return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
        }
        return Promise.resolve({ ok: true, json: async () => ({ seq: 1, command: null }) });
      },
    };
    vm.runInNewContext(bridgeCode, missingSdkCtx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sdkPostMessages.length, 0);
    assert.equal(postMessageCalls.length, 0);
    assert.equal(sdkAcks.length, 1);
    assert.equal(sdkAcks[0].usedSidecarSdk, false);
    assert.equal(sdkAcks[0].error, 'sidecar_sdk_unavailable');
  } finally {
    for (const p of polls) p.close();
    await sidecar.stop();
  }
});

test('(c) two live waiting frames -> targetUrlConversationId routes to the targeted window cleanly', async () => {
  const sidecar = await startSidecar();
  const polls = [];
  try {
    const convA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const convB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const destinationCascade = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    const pollA = startPoll({
      webPort: sidecar.webPort,
      uiToken: sidecar.uiToken,
      frameId: 'win-a',
      urlConversationId: convA,
      autoAck: true,
    });
    polls.push(pollA);
    await waitUntilFrameRegistered(sidecar.endpoint, 'win-a');

    // Slight delay so win-b has a strictly newer connectedAt than win-a.
    await new Promise((r) => setTimeout(r, 15));
    const pollB = startPoll({
      webPort: sidecar.webPort,
      uiToken: sidecar.uiToken,
      frameId: 'win-b',
      urlConversationId: convB,
      autoAck: true,
    });
    polls.push(pollB);
    await waitUntilFrameRegistered(sidecar.endpoint, 'win-b');

    // Target older win-a explicitly by canonical lowercase targetUrlConversationId.
    const focusRes = await requestRaw({
      port: sidecar.endpoint.port,
      method: 'POST',
      reqPath: '/v1/focus',
      headers: controlHeaders(sidecar.endpoint),
      body: JSON.stringify({
        cascadeId: destinationCascade,
        mode: 'single',
        targetUrlConversationId: convA,
      }),
    });
    assert.equal(focusRes.status, 200);
    const body = JSON.parse(focusRes.body);
    assert.equal(body.ok, true);
    assert.deepEqual(body.targetedFrameIds, ['win-a']);
    assert.equal(body.acks[0].frameId, 'win-a');
    await pollA.promise;

    await requestRaw({
      port: sidecar.webPort,
      method: 'POST',
      reqPath: '/_bridge/bye',
      headers: { 'X-Sidecar-Token': sidecar.uiToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ frameId: 'win-b' }),
    });
    await pollB.promise;
  } finally {
    for (const p of polls) p.close();
    await sidecar.stop();
  }
});

test('(d) security, 0600 endpoint.json, CSP connect-src self, single startup log, and SIGTERM cleanup', async () => {
  const sidecar = await startSidecar();
  try {
    const dataStat = fs.lstatSync(sidecar.dataDir);
    const epStat = fs.lstatSync(sidecar.endpointPath);
    assert.ok(epStat.isFile() && !epStat.isSymbolicLink());
    if (process.platform === 'win32') {
      const psScript = [
        "$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        "$d = (Get-Item -LiteralPath $env:CL_DATA_DIR).GetAccessControl()",
        "$f = (Get-Item -LiteralPath $env:CL_EP_PATH).GetAccessControl()",
        "$dr = $d.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }",
        "$fr = $f.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }",
        "if (-not $d.AreAccessRulesProtected -or -not $f.AreAccessRulesProtected) { throw 'ACL_NOT_PROTECTED' }",
        "if (($dr -join ',') -ne $u -or ($fr -join ',') -ne $u) { throw 'ACL_UNEXPECTED_SID' }",
        "Write-Output 'WIN_ACL_OK'",
      ].join('; ');
      const aclOut = execFileSync('powershell', ['-NoProfile', '-Command', psScript], {
        env: { ...process.env, CL_DATA_DIR: sidecar.dataDir, CL_EP_PATH: sidecar.endpointPath },
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
      assert.equal(aclOut, 'WIN_ACL_OK');
    } else {
      assert.equal(dataStat.mode & 0o777, 0o700);
      assert.equal(epStat.uid, process.getuid());
      assert.equal(epStat.mode & 0o777, 0o600);
    }

    assert.equal(sidecar.endpoint.v, 1);
    assert.equal(sidecar.endpoint.plugin, 'orbtile-control-link');
    assert.equal(sidecar.endpoint.version, '0.1.0');
    assert.equal(sidecar.endpoint.host, '127.0.0.1');
    assert.equal(sidecar.endpoint.pid, sidecar.child.pid);
    assert.match(sidecar.endpoint.token, /^[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(sidecar.endpoint.port) && sidecar.endpoint.port > 0);
    assert.ok(typeof sidecar.endpoint.startedAt === 'string' && !Number.isNaN(Date.parse(sidecar.endpoint.startedAt)));

    const validCascade = '5f7cdef1-aecb-4cbe-90ed-7a887c1d0805';
    const validBody = JSON.stringify({ cascadeId: validCascade });
    const badToken = 'deadbeef'.repeat(8);

    const checks = [
      ['missing_bearer', { Host: `127.0.0.1:${sidecar.endpoint.port}`, 'Content-Type': 'application/json' }, validBody, 401],
      ['bad_bearer', { Host: `127.0.0.1:${sidecar.endpoint.port}`, Authorization: 'Bearer ' + badToken, 'Content-Type': 'application/json' }, validBody, 401],
      ['origin_header', controlHeaders(sidecar.endpoint, { Origin: 'http://evil.example' }), validBody, 403],
      ['sec_fetch_site', controlHeaders(sidecar.endpoint, { 'Sec-Fetch-Site': 'cross-site' }), validBody, 403],
      ['wrong_host', controlHeaders(sidecar.endpoint, { Host: `localhost:${sidecar.endpoint.port}` }), validBody, 403],
      ['wrong_ctype', controlHeaders(sidecar.endpoint, { 'Content-Type': 'text/plain' }), validBody, 415],
      ['null_body', controlHeaders(sidecar.endpoint), 'null', 400],
      ['upper_uuid', controlHeaders(sidecar.endpoint), JSON.stringify({ cascadeId: validCascade.toUpperCase() }), 400],
      ['bad_target_uuid', controlHeaders(sidecar.endpoint), JSON.stringify({ cascadeId: validCascade, targetUrlConversationId: 'UPPER-INVALID' }), 400],
      ['bad_uuid', controlHeaders(sidecar.endpoint), JSON.stringify({ cascadeId: '../bad' }), 400],
    ];
    for (const [label, headers, body, expectedStatus] of checks) {
      const res = await requestRaw({
        port: sidecar.endpoint.port,
        method: 'POST',
        reqPath: '/v1/focus',
        headers,
        body,
      });
      assert.equal(res.status, expectedStatus, `${label}: expected ${expectedStatus}, got ${res.status} (${res.body})`);
    }

    // Invalid URL target does not crash controlServer or uiServer
    const badControlUrl = await requestRaw({
      port: sidecar.endpoint.port,
      method: 'GET',
      reqPath: 'http://[',
      headers: { Host: `127.0.0.1:${sidecar.endpoint.port}`, Authorization: 'Bearer ' + sidecar.endpoint.token },
    });
    assert.equal(badControlUrl.status, 400);

    const badUiUrl = await requestRaw({
      port: sidecar.webPort,
      method: 'GET',
      reqPath: 'http://[',
    });
    assert.equal(badUiUrl.status, 400);

    // Ack with usedSidecarSdk: false and error: null must return ok: false
    const ac = new AbortController();
    const pollPromise = requestRaw({
      port: sidecar.webPort,
      method: 'GET',
      reqPath: '/_bridge/poll?frameId=spoof-sdk&afterSeq=0',
      headers: { 'X-Sidecar-Token': sidecar.uiToken },
      signal: ac.signal,
    });
    await waitUntilFrameRegistered(sidecar.endpoint, 'spoof-sdk');
    const spoofFocusPromise = requestRaw({
      port: sidecar.endpoint.port,
      method: 'POST',
      reqPath: '/v1/focus',
      headers: controlHeaders(sidecar.endpoint),
      body: JSON.stringify({ cascadeId: validCascade, mode: 'single', targetFrameId: 'spoof-sdk' }),
    });
    const pollReply = await pollPromise;
    const pollData = JSON.parse(pollReply.body);
    await requestRaw({
      port: sidecar.webPort,
      method: 'POST',
      reqPath: '/_bridge/ack',
      headers: { 'X-Sidecar-Token': sidecar.uiToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: pollData.command.requestId, frameId: 'spoof-sdk', usedSidecarSdk: false, error: null }),
    });
    const spoofFocusRes = await spoofFocusPromise;
    assert.equal(spoofFocusRes.status, 200);
    assert.equal(JSON.parse(spoofFocusRes.body).ok, false);
    ac.abort();

    // CSP, Origin/Host filtering, and UI token enforcement across every uiServer route
    const unauthRoot = await requestRaw({ port: sidecar.webPort, method: 'GET', reqPath: '/' });
    assert.equal(unauthRoot.status, 401);
    const unauthPreload = await requestRaw({ port: sidecar.webPort, method: 'GET', reqPath: '/preload.js' });
    assert.equal(unauthPreload.status, 401);
    const unauthBridge = await requestRaw({ port: sidecar.webPort, method: 'GET', reqPath: '/bridge.js' });
    assert.equal(unauthBridge.status, 401);
    const badUiOrigin = await requestRaw({
      port: sidecar.webPort,
      method: 'GET',
      reqPath: `/?token=${sidecar.uiToken}`,
      headers: { Origin: 'http://evil.example' },
    });
    assert.equal(badUiOrigin.status, 403);
    const badUiFetchSite = await requestRaw({
      port: sidecar.webPort,
      method: 'GET',
      reqPath: `/?token=${sidecar.uiToken}`,
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(badUiFetchSite.status, 403);
    const badUiHost = await requestRaw({
      port: sidecar.webPort,
      method: 'GET',
      reqPath: `/?token=${sidecar.uiToken}`,
      headers: { Host: `evil.example:${sidecar.webPort}` },
    });
    assert.equal(badUiHost.status, 403);

    const rootRes = await requestRaw({
      port: sidecar.webPort,
      method: 'GET',
      reqPath: `/?token=${sidecar.uiToken}`,
    });
    assert.equal(rootRes.status, 200);
    assert.ok(rootRes.body.includes(`/bridge.js?token=${sidecar.uiToken}`));
    const csp = rootRes.headers['content-security-policy'];
    assert.ok(csp && csp.includes("connect-src 'self'"), `missing connect-src 'self' in CSP: ${csp}`);
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(csp.includes("script-src 'self'"));

    const bridgeRes = await requestRaw({ port: sidecar.webPort, method: 'GET', reqPath: `/bridge.js?token=${sidecar.uiToken}` });
    assert.equal(bridgeRes.status, 200);
    assert.equal(bridgeRes.headers['content-security-policy'], csp);

    // Fail-closed startup without ANTIGRAVITY_SIDECAR_UI_TOKEN
    const freePort = await getFreePort();
    const failProc = spawn(process.execPath, [MAIN_PATH], {
      env: { ...process.env, ANTIGRAVITY_SIDECAR_WEB_PORT: String(freePort), ANTIGRAVITY_SIDECAR_UI_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const failCode = await new Promise((resolve) => failProc.once('exit', resolve));
    assert.notEqual(failCode, 0);

    // Trigger /v1/status call and confirm single startup log line only (C6)
    await requestRaw({
      port: sidecar.endpoint.port,
      method: 'GET',
      reqPath: '/v1/status',
      headers: { Host: `127.0.0.1:${sidecar.endpoint.port}`, Authorization: 'Bearer ' + sidecar.endpoint.token },
    });
    const logLines = sidecar.stdoutRef.text.trim().split('\n').filter(Boolean);
    assert.equal(logLines.length, 1, `expected exactly 1 startup log line, got ${logLines.length}: ${sidecar.stdoutRef.text}`);

    // Graceful shutdown removes endpoint.json cleanly (stdin EOF on Windows, SIGTERM on POSIX)
    const epPath = sidecar.endpointPath;
    assert.equal(fs.existsSync(epPath), true);
    if (process.platform === 'win32') {
      sidecar.child.stdin.end();
    } else {
      sidecar.child.kill('SIGTERM');
    }
    await new Promise((resolve) => sidecar.child.once('exit', resolve));
    assert.equal(fs.existsSync(epPath), false, 'endpoint.json should be removed on graceful shutdown');
  } finally {
    await sidecar.stop();
  }
});
