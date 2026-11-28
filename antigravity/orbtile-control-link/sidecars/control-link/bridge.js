(function () {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') || '';
  const urlConversationId = params.get('conversationId') || '';
  const frameId = typeof crypto?.randomUUID === 'function'
    ? crypto.randomUUID()
    : `frame-${Date.now()}-${Math.random().toString(16).slice(2)}`;

  let afterSeq = 0;
  let activeAbort = null;
  let stopped = false;
  let byeSent = false;

  function currentMetaQuery() {
    const q = new URLSearchParams({
      frameId,
      afterSeq: String(afterSeq),
      hasFocus: document.hasFocus() ? '1' : '0',
      visibility: String(document.visibilityState || 'unknown'),
      urlConversationId,
    });
    return q.toString();
  }

  async function secureRequest(url, options) {
    if (window.sidecar && typeof window.sidecar.fetch === 'function') {
      return window.sidecar.fetch(url, options);
    }
    const headers = new Headers(options?.headers || {});
    headers.set('Content-Type', 'application/json');
    if (token) {
      headers.set('X-Sidecar-Token', token);
    }
    return fetch(url, { ...options, headers });
  }

  function dispatchToggleConversation(cascadeId) {
    if (!UUID_RE.test(cascadeId)) {
      throw new Error('invalid_cascade_uuid');
    }
    if (window.sidecar?.ui && typeof window.sidecar.ui.toggleConversation === 'function') {
      window.sidecar.ui.toggleConversation(cascadeId, { openSidePanel: false });
      return true;
    }
    throw new Error('sidecar_sdk_unavailable');
  }

  async function sendAck(requestId, usedSidecarSdk, errorText) {
    await secureRequest('/_bridge/ack', {
      method: 'POST',
      body: JSON.stringify({
        requestId,
        frameId,
        usedSidecarSdk,
        error: errorText || null,
        hasFocus: document.hasFocus(),
        visibility: String(document.visibilityState || 'unknown'),
        urlConversationId,
      }),
    });
  }

  async function pollLoop() {
    while (!stopped) {
      const controller = new AbortController();
      activeAbort = controller;
      try {
        const res = await secureRequest(`/_bridge/poll?${currentMetaQuery()}`, {
          method: 'GET',
          signal: controller.signal,
        });
        if (stopped) break;
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        const data = await res.json();
        if (stopped) break;
        if (typeof data?.seq === 'number' && data.seq > afterSeq) {
          afterSeq = data.seq;
        }
        const cmd = data?.command;
        if (cmd && typeof cmd.requestId === 'string' && typeof cmd.cascadeId === 'string') {
          try {
            const usedSdk = dispatchToggleConversation(cmd.cascadeId);
            await sendAck(cmd.requestId, usedSdk, null);
          } catch (err) {
            await sendAck(cmd.requestId, false, err instanceof Error ? err.message : String(err));
          }
        }
      } catch (err) {
        if (stopped) break;
        if (err && err.name === 'AbortError') {
          continue;
        }
        await new Promise((r) => setTimeout(r, 400));
      } finally {
        if (activeAbort === controller) {
          activeAbort = null;
        }
      }
    }
  }

  function nudgePoll() {
    if (activeAbort) {
      activeAbort.abort();
    }
  }

  function sendBye() {
    if (byeSent) return;
    byeSent = true;
    stopped = true;
    nudgePoll();
    fetch('/_bridge/bye', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'X-Sidecar-Token': token } : {}),
      },
      body: JSON.stringify({ frameId }),
      keepalive: true,
    }).catch(() => {});
  }

  window.addEventListener('focus', nudgePoll);
  window.addEventListener('blur', nudgePoll);
  document.addEventListener('visibilitychange', nudgePoll);
  window.addEventListener('pagehide', sendBye);
  window.addEventListener('beforeunload', sendBye);

  void pollLoop();
})();
