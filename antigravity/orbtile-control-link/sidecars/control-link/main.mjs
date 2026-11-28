/**
 * Orbtile Control Link - authenticated loopback sidecar bridge.
 *
 * Exposes:
 *   1) UI HTTP server on 127.0.0.1:${ANTIGRAVITY_SIDECAR_WEB_PORT} (strict CSP,
 *      loaded by Antigravity's pre-warmed hidden sidecar-iframe via plugin://).
 *   2) Control HTTP server on 127.0.0.1:0 (ephemeral loopback port discovered via
 *      mode-0600 endpoint.json in ANTIGRAVITY_EXECUTABLE_DATA_DIR), protected by
 *      Origin/Sec-Fetch rejection, strict Host check, and per-process Bearer auth.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIND_HOST = '127.0.0.1';
const PLUGIN_NAME = 'orbtile-control-link';
const PLUGIN_VERSION = '0.1.0';
const STALE_FRAME_MS = 5_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STRICT_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'self'",
  "style-src 'none'",
  "img-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const WEB_PORT = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '', 10);
const UI_TOKEN = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
if (!Number.isInteger(WEB_PORT) || WEB_PORT <= 0) {
  throw new Error('Missing or invalid ANTIGRAVITY_SIDECAR_WEB_PORT');
}
if (!UI_TOKEN) {
  throw new Error('Missing or invalid ANTIGRAVITY_SIDECAR_UI_TOKEN');
}

function loadPreloadJs() {
  const candidates = [
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(os.homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, 'utf-8');
    }
  }
  return '';
}

const SAFE_UI_TOKEN = encodeURIComponent(UI_TOKEN).replace(
  /[!'()*]/g,
  (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
);
const PRELOAD_JS = loadPreloadJs();
const BRIDGE_JS = fs.readFileSync(path.join(__dirname, 'bridge.js'), 'utf-8');
const ROOT_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head><meta charset="utf-8"><title>Orbtile Control Link</title></head>',
  '<body>',
  `<script src="/preload.js?token=${SAFE_UI_TOKEN}"></script>`,
  `<script src="/bridge.js?token=${SAFE_UI_TOKEN}"></script>`,
  '</body>',
  '</html>',
  '',
].join('\n');

function tokenEquals(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || expected.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function securityHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'Content-Security-Policy': STRICT_CSP,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  res.writeHead(status, securityHeaders('application/json; charset=utf-8'));
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('payload_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function dataDirPath() {
  return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
    || path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', PLUGIN_NAME, 'control-link', 'data');
}

function protectWindowsDacl(targetPath, grantRule) {
  const csv = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  const match = /"([^"]+)"\s*$/.exec(csv);
  const sid = match ? match[1].trim() : '';
  if (!/^S-1-[0-9-]+$/.test(sid)) {
    throw new Error('Unable to resolve current Windows user SID');
  }
  execFileSync('icacls', [targetPath, '/inheritance:r', '/grant:r', `*${sid}:${grantRule}`], {
    windowsHide: true,
    stdio: 'ignore',
  });
}

function writeEndpointAtomic(dirPath, endpointInfo) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    protectWindowsDacl(dirPath, '(OI)(CI)F');
  } else {
    fs.chmodSync(dirPath, 0o700);
  }
  const targetPath = path.join(dirPath, 'endpoint.json');
  const tmpPath = path.join(dirPath, `.endpoint.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const payload = JSON.stringify(endpointInfo);
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (process.platform === 'win32') {
      protectWindowsDacl(tmpPath, 'F');
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  return targetPath;
}

function removeEndpointIfOwned(endpointPath, expectedToken) {
  if (!endpointPath) return;
  try {
    const st = fs.lstatSync(endpointPath);
    if (!st.isFile()) return;
    const parsed = JSON.parse(fs.readFileSync(endpointPath, 'utf8'));
    if (parsed?.token === expectedToken) {
      fs.unlinkSync(endpointPath);
    }
  } catch {
    // Ignore missing or already-removed endpoint files during shutdown.
  }
}

// Active iframe tracking + command dispatch queues.
const frames = new Map();
const pendingAcks = new Map();
let commandSeq = 0;

function recordFrame(meta) {
  const now = Date.now();
  const prev = frames.get(meta.frameId);
  const entry = {
    frameId: meta.frameId,
    hasFocus: Boolean(meta.hasFocus),
    visibility: meta.visibility || 'unknown',
    urlConversationId: typeof meta.urlConversationId === 'string' ? meta.urlConversationId : '',
    connectedAt: prev?.connectedAt ?? now,
    lastSeenAt: now,
    queue: prev?.queue ?? [],
    waiter: prev?.waiter ?? null,
  };
  frames.set(meta.frameId, entry);
  return entry;
}

function resolveWaiter(frame, result) {
  if (!frame.waiter) return false;
  const w = frame.waiter;
  frame.waiter = null;
  clearTimeout(w.timer);
  sendJson(w.res, 200, result);
  return true;
}

function deleteFrame(frameId) {
  const frame = frames.get(frameId);
  if (!frame) return false;
  if (frame.waiter) {
    const w = frame.waiter;
    frame.waiter = null;
    clearTimeout(w.timer);
    sendJson(w.res, 200, { seq: commandSeq, command: null, bye: true });
  }
  return frames.delete(frameId);
}

function pruneStaleFrames() {
  const cutoff = Date.now() - STALE_FRAME_MS;
  for (const [id, f] of frames.entries()) {
    if (!f.waiter && f.lastSeenAt < cutoff) {
      frames.delete(id);
    }
  }
}

function enqueueToFrame(frame, command) {
  commandSeq += 1;
  const envelope = { seq: commandSeq, command };
  if (resolveWaiter(frame, envelope)) {
    return;
  }
  frame.queue.push(envelope);
}

function normalizeId(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function selectTargetFrames(cascadeId, mode, targetFrameId, targetUrlConversationId) {
  pruneStaleFrames();
  const waiting = Array.from(frames.values()).filter((f) => Boolean(f.waiter));
  if (waiting.length === 0) return [];
  if (mode === 'broadcast') return waiting;
  if (targetFrameId) {
    const exact = waiting.find((f) => f.frameId === targetFrameId);
    return exact ? [exact] : [];
  }
  if (typeof targetUrlConversationId === 'string') {
    const targetUrl = normalizeId(targetUrlConversationId);
    const byTargetUrl = waiting
      .filter((f) => normalizeId(f.urlConversationId) === targetUrl)
      .sort((a, b) => b.connectedAt - a.connectedAt);
    if (byTargetUrl.length > 0) return [byTargetUrl[0]];
  }
  const targetCascade = normalizeId(cascadeId);
  const bySameConvo = waiting
    .filter((f) => normalizeId(f.urlConversationId) === targetCascade)
    .sort((a, b) => b.connectedAt - a.connectedAt);
  if (bySameConvo.length > 0) return [bySameConvo[0]];
  const byNonEmptyUrl = waiting
    .filter((f) => normalizeId(f.urlConversationId).length > 0)
    .sort((a, b) => b.connectedAt - a.connectedAt);
  if (byNonEmptyUrl.length > 0) return [byNonEmptyUrl[0]];
  waiting.sort((a, b) => b.connectedAt - a.connectedAt);
  return [waiting[0]];
}

function snapshotFrames() {
  pruneStaleFrames();
  return Array.from(frames.values()).map((f) => ({
    frameId: f.frameId,
    hasFocus: f.hasFocus,
    visibility: f.visibility,
    urlConversationId: f.urlConversationId,
    connectedAt: f.connectedAt,
    lastSeenAt: f.lastSeenAt,
    hasLongPollWaiting: Boolean(f.waiter),
  }));
}

function parseRequestUrl(req, port) {
  try {
    return new URL(req.url || '/', `http://${BIND_HOST}:${port}`);
  } catch {
    return null;
  }
}

function validateUiToken(req, url) {
  if (!UI_TOKEN) return false;
  const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token') || '';
  return tokenEquals(String(provided), UI_TOKEN);
}

function passesUiTransportSecurity(req, res) {
  if (req.socket.remoteAddress !== BIND_HOST) {
    sendJson(res, 403, { error: 'loopback_only' });
    return false;
  }
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
    sendJson(res, 403, { error: 'browser_origin_rejected' });
    return false;
  }
  const origin = String(req.headers.origin || '').toLowerCase();
  if (origin && !origin.startsWith('plugin://')) {
    sendJson(res, 403, { error: 'browser_origin_rejected' });
    return false;
  }
  const host = req.headers.host;
  if (host !== `${BIND_HOST}:${WEB_PORT}` && host !== `localhost:${WEB_PORT}`) {
    sendJson(res, 403, { error: 'invalid_host_header' });
    return false;
  }
  return true;
}

const uiServer = http.createServer(async (req, res) => {
  if (!passesUiTransportSecurity(req, res)) {
    return;
  }
  const url = parseRequestUrl(req, WEB_PORT);
  if (!url) {
    sendJson(res, 400, { error: 'bad_request' });
    return;
  }

  if (!validateUiToken(req, url)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/preload.js') {
    res.writeHead(200, securityHeaders('application/javascript; charset=utf-8'));
    res.end(PRELOAD_JS);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/bridge.js') {
    res.writeHead(200, securityHeaders('application/javascript; charset=utf-8'));
    res.end(BRIDGE_JS);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, securityHeaders('text/html; charset=utf-8'));
    res.end(ROOT_HTML);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/_sidecar/get-conversation-metadata') {
    sendJson(res, 200, {});
    return;
  }

  if (req.method === 'GET' && url.pathname === '/_bridge/poll') {
    const frameId = url.searchParams.get('frameId') || '';
    if (!frameId || frameId.length > 128) {
      sendJson(res, 400, { error: 'invalid_frame_id' });
      return;
    }
    const afterSeq = Number.parseInt(url.searchParams.get('afterSeq') || '0', 10) || 0;
    const frame = recordFrame({
      frameId,
      hasFocus: url.searchParams.get('hasFocus') === '1',
      visibility: url.searchParams.get('visibility') || 'unknown',
      urlConversationId: url.searchParams.get('urlConversationId') || '',
    });

    // Drop already-seen commands.
    while (frame.queue.length > 0 && frame.queue[0].seq <= afterSeq) {
      frame.queue.shift();
    }
    if (frame.queue.length > 0) {
      sendJson(res, 200, frame.queue.shift());
      return;
    }

    if (frame.waiter) {
      const stale = frame.waiter;
      frame.waiter = null;
      clearTimeout(stale.timer);
      sendJson(stale.res, 200, { seq: commandSeq, command: null, superseded: true });
    }

    const timer = setTimeout(() => {
      if (frame.waiter?.res === res) {
        frame.waiter = null;
        frame.lastSeenAt = Date.now();
        sendJson(res, 200, { seq: commandSeq, command: null });
      }
    }, 15_000);

    frame.waiter = { res, timer };
    req.on('close', () => {
      if (frame.waiter?.res === res) {
        clearTimeout(timer);
        frame.waiter = null;
        // Remove closed window sessions promptly when socket drops before response ends.
        if (!res.writableEnded) {
          frames.delete(frameId);
        }
      }
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/_bridge/bye') {
    try {
      const body = await readJsonBody(req, 4096);
      const frameId = typeof body.frameId === 'string' ? body.frameId.trim() : '';
      if (!frameId || frameId.length > 128) {
        sendJson(res, 400, { error: 'invalid_frame_id' });
        return;
      }
      deleteFrame(frameId);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, err?.status || 400, { error: err?.message || 'bad_request' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/_bridge/ack') {
    try {
      const body = await readJsonBody(req, 4096);
      const requestId = typeof body.requestId === 'string' ? body.requestId : '';
      const frameId = typeof body.frameId === 'string' ? body.frameId : '';
      if (frameId && frames.has(frameId)) {
        recordFrame({
          frameId,
          hasFocus: body.hasFocus,
          visibility: body.visibility,
          urlConversationId: body.urlConversationId,
        });
      }
      const pending = pendingAcks.get(requestId);
      if (pending) {
        pending.acks.push({
          frameId,
          usedSidecarSdk: Boolean(body.usedSidecarSdk),
          error: body.error ?? null,
          hasFocus: Boolean(body.hasFocus),
          visibility: body.visibility || 'unknown',
          urlConversationId: body.urlConversationId || '',
          ackedAt: new Date().toISOString(),
        });
        if (pending.acks.length >= pending.expected) {
          clearTimeout(pending.timer);
          pendingAcks.delete(requestId);
          pending.resolve(pending.acks);
        }
      }
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, err?.status || 400, { error: err?.message || 'bad_request' });
    }
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
});

const controlToken = crypto.randomBytes(32).toString('hex');
let controlPort = 0;
let endpointFilePath = '';

function passesControlSecurity(req, res) {
  if (req.socket.remoteAddress !== BIND_HOST) {
    sendJson(res, 403, { error: 'loopback_only' });
    return false;
  }
  if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
    sendJson(res, 403, { error: 'browser_origin_rejected' });
    return false;
  }
  if (req.headers.host !== `${BIND_HOST}:${controlPort}`) {
    sendJson(res, 403, { error: 'invalid_host_header' });
    return false;
  }
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!tokenEquals(bearer, controlToken)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return false;
  }
  return true;
}

const controlServer = http.createServer(async (req, res) => {
  if (!passesControlSecurity(req, res)) {
    return;
  }
  const url = parseRequestUrl(req, controlPort);
  if (!url) {
    sendJson(res, 400, { error: 'bad_request' });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/status') {
    sendJson(res, 200, {
      ok: true,
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      pid: process.pid,
      webPort: WEB_PORT,
      controlPort,
      activeFrames: snapshotFrames(),
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/focus') {
    const ctype = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ctype !== 'application/json') {
      sendJson(res, 415, { error: 'unsupported_media_type' });
      return;
    }
    let body;
    try {
      body = await readJsonBody(req, 4096);
    } catch (err) {
      sendJson(res, err?.status || 400, { error: err?.message || 'invalid_json' });
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'invalid_json' });
      return;
    }

    const cascadeId = typeof body.cascadeId === 'string' ? body.cascadeId.trim() : '';
    if (!UUID_RE.test(cascadeId)) {
      sendJson(res, 400, { error: 'invalid_cascade_id' });
      return;
    }

    const mode = body.mode === 'broadcast' ? 'broadcast' : 'single';
    const targetFrameId = typeof body.targetFrameId === 'string' ? body.targetFrameId.trim() : '';
    let targetUrlConversationId = null;
    if (body.targetUrlConversationId !== undefined && body.targetUrlConversationId !== null) {
      if (typeof body.targetUrlConversationId !== 'string') {
        sendJson(res, 400, { error: 'invalid_target_conversation_id' });
        return;
      }
      const trimmedTarget = body.targetUrlConversationId.trim();
      if (trimmedTarget !== '' && !UUID_RE.test(trimmedTarget)) {
        sendJson(res, 400, { error: 'invalid_target_conversation_id' });
        return;
      }
      targetUrlConversationId = trimmedTarget;
    }
    const targets = selectTargetFrames(cascadeId, mode, targetFrameId, targetUrlConversationId);
    if (targets.length === 0) {
      sendJson(res, 503, { error: 'no_active_frames', activeFrames: snapshotFrames() });
      return;
    }

    const requestId = crypto.randomUUID();
    const acks = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        const entry = pendingAcks.get(requestId);
        pendingAcks.delete(requestId);
        resolve(entry ? entry.acks : []);
      }, 1500);
      pendingAcks.set(requestId, { expected: targets.length, acks: [], timer, resolve });
      for (const frame of targets) {
        enqueueToFrame(frame, { requestId, cascadeId });
      }
    });

    sendJson(res, 200, {
      ok: acks.some((a) => a.usedSidecarSdk === true && !a.error),
      requestId,
      mode,
      cascadeId,
      targetedFrameIds: targets.map((t) => t.frameId),
      acks,
    });
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  removeEndpointIfOwned(endpointFilePath, controlToken);
  for (const frame of frames.values()) {
    if (frame.waiter) {
      clearTimeout(frame.waiter.timer);
      frame.waiter = null;
    }
  }
  uiServer.closeAllConnections?.();
  controlServer.closeAllConnections?.();
  uiServer.close(() => controlServer.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 500).unref();
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, shutdown);
}
process.stdin.on('end', shutdown);
process.stdin.resume();
process.on('exit', () => removeEndpointIfOwned(endpointFilePath, controlToken));

uiServer.listen(WEB_PORT, BIND_HOST, () => {
  controlServer.listen(0, BIND_HOST, () => {
    controlPort = controlServer.address().port;
    endpointFilePath = writeEndpointAtomic(dataDirPath(), {
      v: 1,
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      host: BIND_HOST,
      port: controlPort,
      pid: process.pid,
      token: controlToken,
      startedAt: new Date().toISOString(),
    });
    console.log(`[sidecar] listening on ${BIND_HOST}:${WEB_PORT} (control ${BIND_HOST}:${controlPort})`);
  });
});
