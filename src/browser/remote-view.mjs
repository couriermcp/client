import {detectSignedInTab, inspectCdpTabs} from './cdp.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 820;

const SPECIAL_KEY_CODES = {
  Backspace: {keyCode: 8, code: 'Backspace'},
  Tab: {keyCode: 9, code: 'Tab'},
  Enter: {keyCode: 13, code: 'Enter'},
  Escape: {keyCode: 27, code: 'Escape'},
  Space: {keyCode: 32, code: 'Space'},
  PageUp: {keyCode: 33, code: 'PageUp'},
  PageDown: {keyCode: 34, code: 'PageDown'},
  End: {keyCode: 35, code: 'End'},
  Home: {keyCode: 36, code: 'Home'},
  ArrowLeft: {keyCode: 37, code: 'ArrowLeft'},
  ArrowUp: {keyCode: 38, code: 'ArrowUp'},
  ArrowRight: {keyCode: 39, code: 'ArrowRight'},
  ArrowDown: {keyCode: 40, code: 'ArrowDown'},
  Delete: {keyCode: 46, code: 'Delete'},
};

function safeHost(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).hostname || '';
  } catch {
    return '';
  }
}

function clamp(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function choosePageTarget(entries, channel) {
  const pages = entries.filter(e => e && e.type === 'page' && typeof e.webSocketDebuggerUrl === 'string' && e.webSocketDebuggerUrl.startsWith('ws://127.0.0.1:'));
  if (pages.length === 0) return null;
  const preferred = pages.find(p => {
    const u = String(p.url || '').toLowerCase();
    if (!u.startsWith('https://')) return false;
    if (channel === 'jd.portal' && (u.includes('wl.jdl.com') || u.includes('logistics-center.jdl.com'))) return true;
    return u.includes('jdl.com') || u.includes('jd.com');
  });
  return preferred || pages.find(p => String(p.url || '').startsWith('https://')) || pages[0];
}

class WsCdpClient {
  constructor(wsUrl, {WebSocketImpl = globalThis.WebSocket, onEvent = () => {}, onClose = () => {}} = {}) {
    this.wsUrl = wsUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.onEvent = onEvent;
    this.onClose = onClose;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
    this.closed = false;
  }

  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (typeof this.WebSocketImpl !== 'function') {
        reject(new Error('websocket_unavailable'));
        return;
      }
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('cdp_ws_timeout'));
      }, timeoutMs);
      timer.unref?.();

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const onError = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('cdp_ws_error'));
        }
      };
      const onClose = () => {
        this.closed = true;
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error('cdp_ws_closed'));
        }
        this.pending.clear();
        this.onClose();
      };
      const onMessage = ev => {
        const raw = typeof ev === 'string' ? ev : (typeof ev?.data === 'string' ? ev.data : Buffer.from(ev?.data || '').toString('utf8'));
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (msg.id != null) {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || 'cdp_error'));
          else entry.resolve(msg.result ?? {});
          return;
        }
        if (msg.method) {
          try { this.onEvent(msg.method, msg.params || {}); } catch { /* ignore */ }
        }
      };

      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', onError);
        ws.addEventListener('close', onClose);
        ws.addEventListener('message', onMessage);
      } else if (typeof ws.on === 'function') {
        ws.on('open', onOpen);
        ws.on('error', onError);
        ws.on('close', onClose);
        ws.on('message', data => onMessage({data}));
      }
    });
  }

  send(method, params = {}, timeoutMs = 8000) {
    if (this.closed || !this.ws) return Promise.reject(new Error('cdp_ws_closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('cdp_cmd_timeout'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {resolve, reject, timer});
      try {
        this.ws.send(JSON.stringify({id, method, params}));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('cdp_ws_closed'));
    }
    this.pending.clear();
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }
}

/**
 * Streams a local loopback Chrome tab (launched with --remote-debugging-port)
 * as JPEG screencast frames and relays sanitized pointer/keyboard/scroll events.
 * Zero credentials ever leave the host; all carrier traffic runs directly inside
 * the host's real Chrome profile.
 */
export function createRemoteBrowserBridge({
  debugPort,
  channel = 'jd.portal',
  launchUrl = '',
  webConfig = null,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  onManualFinish = null,
  onSignedIn = null,
  connectTimeoutMs = 15000,
} = {}) {
  let closed = false;
  let client = null;
  let currentTargetId = '';
  let pageUrl = launchUrl;
  let seq = 0;
  let latestFrame = null;
  let viewportWidth = DEFAULT_WIDTH;
  let viewportHeight = DEFAULT_HEIGHT;
  let signedInDetected = false;
  let manualFinishTriggered = false;
  let lastScreencastAt = 0;
  let captureInFlight = false;
  let retargetTimer = null;
  const loginSeen = new Set();
  const waiters = new Set();

  function pushFrame(base64Data, width = viewportWidth, height = viewportHeight) {
    if (!base64Data || closed) return;
    const bytes = Buffer.from(base64Data, 'base64');
    if (bytes.length === 0) return;
    seq += 1;
    viewportWidth = Number(width) > 0 ? Math.round(Number(width)) : viewportWidth;
    viewportHeight = Number(height) > 0 ? Math.round(Number(height)) : viewportHeight;
    latestFrame = {
      seq,
      bytes,
      width: viewportWidth,
      height: viewportHeight,
      pageHost: safeHost(pageUrl),
      updatedAt: Date.now(),
    };
    for (const waiter of [...waiters]) {
      if (seq > waiter.afterSeq) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(latestFrame);
      }
    }
  }

  async function captureFallbackFrame() {
    if (closed || !client || client.closed || captureInFlight) return;
    captureInFlight = true;
    try {
      const metrics = await client.send('Page.getLayoutMetrics', {}, 3000).catch(() => null);
      const w = metrics?.cssVisualViewport?.clientWidth || metrics?.layoutViewport?.clientWidth || viewportWidth;
      const h = metrics?.cssVisualViewport?.clientHeight || metrics?.layoutViewport?.clientHeight || viewportHeight;
      const shot = await client.send('Page.captureScreenshot', {format: 'jpeg', quality: 75}, 5000);
      if (shot?.data) pushFrame(shot.data, w, h);
    } catch {
      /* ignore transient capture failures during navigation */
    } finally {
      captureInFlight = false;
    }
  }

  async function fetchRawTargets() {
    const res = await fetchImpl(`http://127.0.0.1:${debugPort}/json/list`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res?.ok) return [];
    const list = await res.json();
    return Array.isArray(list) ? list : [];
  }

  async function attachToTarget(target) {
    if (closed || !target?.webSocketDebuggerUrl) return false;
    const prev = client;
    currentTargetId = String(target.id || target.targetId || '');
    pageUrl = String(target.url || pageUrl);
    if (prev) {
      client = null;
      prev.close();
    }

    const nextClient = new WsCdpClient(target.webSocketDebuggerUrl, {
      WebSocketImpl,
      onEvent(method, params) {
        if (method === 'Page.screencastFrame') {
          lastScreencastAt = Date.now();
          const meta = params.metadata || {};
          pushFrame(params.data, meta.deviceWidth || viewportWidth, meta.deviceHeight || viewportHeight);
          if (params.sessionId != null) {
            nextClient.send('Page.screencastFrameAck', {sessionId: params.sessionId}, 3000).catch(() => {});
          }
        } else if (method === 'Page.frameNavigated' && !params.frame?.parentId && params.frame?.url) {
          pageUrl = String(params.frame.url);
          checkSignedInFromTabs([{id: currentTargetId, targetId: currentTargetId, type: 'page', url: pageUrl}]);
        }
      },
      onClose() {
        if (client === nextClient) client = null;
      },
    });

    await nextClient.connect(6000);
    if (closed) {
      nextClient.close();
      return false;
    }
    client = nextClient;
    await nextClient.send('Page.enable', {}, 5000).catch(() => {});
    await nextClient.send('Page.bringToFront', {}, 3000).catch(() => {});
    await nextClient.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 75,
      maxWidth: DEFAULT_WIDTH,
      maxHeight: DEFAULT_HEIGHT,
      everyNthFrame: 1,
    }, 5000).catch(() => {});

    // Capture an immediate initial frame so idle pages appear instantly.
    setTimeout(() => {
      if (!closed && Date.now() - lastScreencastAt > 300) {
        captureFallbackFrame().catch(() => {});
      }
    }, 350).unref?.();
    return true;
  }

  function checkSignedInFromTabs(tabs) {
    if (signedInDetected || closed) return;
    if (detectSignedInTab(tabs, loginSeen, {channel, launchUrl, webConfig})) {
      signedInDetected = true;
      try { onSignedIn?.(); } catch { /* ignore */ }
    }
  }

  async function ensureConnected({wait = false} = {}) {
    const deadline = Date.now() + (wait ? connectTimeoutMs : 0);
    while (!closed) {
      try {
        const raw = await fetchRawTargets();
        const pages = raw
          .filter(e => e && e.type === 'page')
          .map(e => ({id: String(e.id || ''), targetId: String(e.id || ''), type: 'page', url: String(e.url || ''), webSocketDebuggerUrl: e.webSocketDebuggerUrl}));
        checkSignedInFromTabs(pages);
        const target = choosePageTarget(raw, channel);
        if (target) {
          const targetId = String(target.id || '');
          pageUrl = String(target.url || pageUrl);
          if (!client || client.closed || targetId !== currentTargetId) {
            await attachToTarget(target);
          }
          return true;
        }
      } catch {
        /* Chrome may still be booting */
      }
      if (!wait || Date.now() >= deadline) return false;
      await sleep(250);
    }
    return false;
  }

  async function start() {
    const ok = await ensureConnected({wait: true});
    if (!closed) {
      retargetTimer = setInterval(async () => {
        if (closed) return;
        try {
          const tabs = await inspectCdpTabs(debugPort, {fetchImpl, timeoutMs: 1500});
          checkSignedInFromTabs(tabs);
          if (!client || client.closed) {
            await ensureConnected({wait: false});
          } else {
            const active = tabs.find(t => t.id === currentTargetId);
            if (active?.url) pageUrl = active.url;
            else if (tabs.length > 0) await ensureConnected({wait: false});
            if (Date.now() - lastScreencastAt > 1800) {
              await captureFallbackFrame();
            }
          }
        } catch { /* ignore */ }
      }, 1500);
      retargetTimer.unref?.();
    }
    return ok;
  }

  function waitForFrame(afterSeq = 0, timeoutMs = 2500) {
    if (closed) return Promise.resolve(null);
    if (latestFrame && latestFrame.seq > afterSeq) return Promise.resolve(latestFrame);
    if (client && !client.closed && Date.now() - lastScreencastAt > 900) {
      captureFallbackFrame().catch(() => {});
    }
    return new Promise(resolve => {
      const waiter = {afterSeq, resolve, timer: null};
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        resolve(latestFrame && latestFrame.seq > afterSeq ? latestFrame : null);
      }, Math.max(200, Math.min(timeoutMs, 5000)));
      waiter.timer.unref?.();
      waiters.add(waiter);
    });
  }

  async function dispatchInput(payload) {
    if (closed || !payload || typeof payload !== 'object') return {ok: false, reason: 'closed'};
    const kind = String(payload.kind || '');
    if (kind === 'finish') {
      manualFinishTriggered = true;
      try { onManualFinish?.(); } catch { /* ignore */ }
      return {ok: true, finishing: true};
    }
    if (!client || client.closed) {
      const reconnected = await ensureConnected({wait: false});
      if (!reconnected || !client) return {ok: false, reason: 'connecting'};
    }
    if (kind === 'mouse') {
      const type = String(payload.type || '');
      if (!['mousePressed', 'mouseMoved', 'mouseReleased', 'mouseWheel'].includes(type)) {
        return {ok: false, reason: 'invalid_mouse_type'};
      }
      const x = clamp(payload.x, 0, viewportWidth);
      const y = clamp(payload.y, 0, viewportHeight);
      const button = ['left', 'right', 'middle', 'none'].includes(payload.button) ? payload.button : (type === 'mouseMoved' || type === 'mouseWheel' ? 'none' : 'left');
      const params = {
        type,
        x,
        y,
        button,
        clickCount: type === 'mousePressed' || type === 'mouseReleased' ? Math.max(1, Math.min(3, Number(payload.clickCount) || 1)) : 0,
        ...(Number.isInteger(payload.buttons) ? {buttons: payload.buttons} : {}),
        ...(type === 'mouseWheel' ? {deltaX: clamp(payload.deltaX, -1200, 1200), deltaY: clamp(payload.deltaY, -1200, 1200)} : {}),
      };
      await client.send('Input.dispatchMouseEvent', params, 4000);
    } else if (kind === 'key') {
      const type = String(payload.type || '');
      if (!['keyDown', 'keyUp', 'rawKeyDown'].includes(type)) return {ok: false, reason: 'invalid_key_type'};
      const key = String(payload.key || '').slice(0, 32);
      const spec = SPECIAL_KEY_CODES[key];
      const text = type === 'keyDown' && key.length === 1 ? key : (key === 'Enter' && type === 'keyDown' ? '\r' : '');
      await client.send('Input.dispatchKeyEvent', {
        type,
        key,
        code: String(payload.code || spec?.code || ''),
        windowsVirtualKeyCode: Number.isInteger(payload.keyCode) ? payload.keyCode : (spec?.keyCode || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0)),
        ...(text ? {text, unmodifiedText: text} : {}),
      }, 4000);
    } else if (kind === 'text') {
      const text = String(payload.text || '').slice(0, 512);
      if (text) {
        await client.send('Input.insertText', {text}, 4000);
      }
    } else if (kind === 'reload') {
      await client.send('Page.reload', {ignoreCache: false}, 5000);
    } else if (kind === 'back') {
      const hist = await client.send('Page.getNavigationHistory', {}, 4000).catch(() => null);
      if (hist && hist.currentIndex > 0 && hist.entries?.[hist.currentIndex - 1]) {
        await client.send('Page.navigateToHistoryEntry', {entryId: hist.entries[hist.currentIndex - 1].id}, 4000);
      }
    } else {
      return {ok: false, reason: 'unknown_input'};
    }

    // Ensure responsive frame refresh even if Chrome skips screencast on tiny input changes.
    setTimeout(() => {
      if (!closed && Date.now() - lastScreencastAt > 250) {
        captureFallbackFrame().catch(() => {});
      }
    }, 260).unref?.();
    return {ok: true};
  }

  /**
   * Gracefully shuts down the dedicated Chrome instance over CDP (`Browser.close`),
   * flushing SQLite cookies and Local State cleanly (equivalent to pressing ⌘Q).
   */
  async function closeBrowser() {
    try {
      if (client && !client.closed) {
        await client.send('Browser.close', {}, 3000);
        return true;
      }
    } catch { /* fall through to /json/version browser socket */ }
    try {
      const res = await fetchImpl(`http://127.0.0.1:${debugPort}/json/version`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res?.ok) {
        const info = await res.json();
        if (typeof info?.webSocketDebuggerUrl === 'string' && info.webSocketDebuggerUrl.startsWith('ws://127.0.0.1:')) {
          const browserWs = new WsCdpClient(info.webSocketDebuggerUrl, {WebSocketImpl});
          await browserWs.connect(3000);
          await browserWs.send('Browser.close', {}, 3000).catch(() => {});
          browserWs.close();
          return true;
        }
      }
    } catch { /* ignore */ }
    return false;
  }

  function state() {
    return {
      connected: Boolean(client && !client.closed),
      seq,
      width: viewportWidth,
      height: viewportHeight,
      pageHost: safeHost(pageUrl),
      signedInDetected,
      manualFinishTriggered,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    if (retargetTimer) {
      clearInterval(retargetTimer);
      retargetTimer = null;
    }
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    waiters.clear();
    if (client) {
      client.close();
      client = null;
    }
  }

  return {
    start,
    waitForFrame,
    dispatchInput,
    closeBrowser,
    state,
    close,
  };
}
