import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createActionManager} from '../src/auth/action-manager.mjs';
import {startCredentialPortal} from '../src/auth/portal.mjs';
import {guiChromeArgs, launchChrome, launchChromeGui, probeMacKeychainSession} from '../src/browser/cdp.mjs';
import {createRemoteBrowserBridge} from '../src/browser/remote-view.mjs';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';

test('launchChromeGui supports headless fallback on headless Linux ONLY when allowHeadlessFallback + debugPort are set', () => {
  const spawned = [];
  const res = launchChromeGui({
    profile: '/tmp/cmcp-headless-test',
    url: 'https://wl.jdl.com/login',
    allowedOrigins: ['https://wl.jdl.com'],
    binary: '/usr/bin/google-chrome',
    platform: 'linux',
    env: {},
    debugPort: 45123,
    allowHeadlessFallback: true,
    spawnImpl: (cmd, args) => {
      spawned.push({cmd, args});
      return {pid: 999, on() {}, unref() {}};
    },
  });
  assert.equal(res.headless, true);
  assert.equal(res.debugPort, 45123);
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].args.includes('--headless=new'));
  assert.ok(spawned[0].args.includes('--remote-debugging-port=45123'));

  // Without allowHeadlessFallback it still rejects headless Linux cleanly.
  assert.throws(() => launchChromeGui({
    profile: '/tmp/cmcp-headless-test',
    url: 'https://wl.jdl.com/login',
    allowedOrigins: ['https://wl.jdl.com'],
    binary: '/usr/bin/google-chrome',
    platform: 'linux',
    env: {},
    debugPort: 45123,
    allowHeadlessFallback: false,
    spawnImpl: () => ({pid: 1, on() {}, unref() {}}),
  }), {code: 'interactive_browser_unavailable'});

  // Without debugPort, guiChromeArgs stays strictly headed without remote-debugging.
  const headedArgs = guiChromeArgs('/tmp/cmcp-headed', 'https://wl.jdl.com/login', ['https://wl.jdl.com']);
  assert.equal(headedArgs.some(a => /headless|remote-debugging/.test(a)), false);
});

test('portal remote_browser stage serves JPEG frames, validates CSRF + Origin on /remote/input, and serves HEAD safely', async () => {
  const receivedInputs = [];
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const fakeBridge = {
    async waitForFrame(after) {
      if (after >= 1) return null;
      return {seq: 1, bytes: fakeJpeg, width: 1280, height: 820, pageHost: 'wl.jdl.com'};
    },
    async dispatchInput(payload) {
      receivedInputs.push(payload);
      return {ok: true};
    },
    state() {
      return {connected: true, seq: 1, width: 1280, height: 820, pageHost: 'wl.jdl.com', signedInDetected: false};
    },
    close() {},
  };

  const portal = await startCredentialPortal({title: 'JD Portal Remote', carrier: 'jd'});
  portal.allowHost('jd-test.trycloudflare.com');
  portal.setRemoteBrowser(fakeBridge);
  portal.setStage('remote_browser', {note: 'Test note'});

  try {
    // HEAD is non-mutating and returns 200
    const head = await fetch(portal.desktopUrl, {method: 'HEAD'});
    assert.equal(head.status, 200);

    // GET renders remote browser viewer HTML with CSRF token
    const page = await fetch(portal.desktopUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('/remote/frame'));
    assert.ok(html.includes('/remote/input'));
    const csrfMatch = /CSRF="([0-9a-f]{64})"/.exec(html);
    assert.ok(csrfMatch, 'CSRF token embedded in remote browser page');
    const csrf = csrfMatch[1];

    // GET /remote/frame returns JPEG + metadata headers
    const frameRes = await fetch(`${portal.desktopUrl}remote/frame?after=0`);
    assert.equal(frameRes.status, 200);
    assert.equal(frameRes.headers.get('content-type'), 'image/jpeg');
    assert.equal(frameRes.headers.get('x-frame-seq'), '1');
    assert.equal(frameRes.headers.get('x-page-host'), 'wl.jdl.com');
    assert.deepEqual(Buffer.from(await frameRes.arrayBuffer()), fakeJpeg);

    // Subsequent frame poll returns 204 when unchanged
    const noChange = await fetch(`${portal.desktopUrl}remote/frame?after=1`);
    assert.equal(noChange.status, 204);

    // POST /remote/input rejects wrong Origin (403) and missing CSRF (403)
    const badOrigin = await fetch(`${portal.desktopUrl}remote/input`, {
      method: 'POST',
      headers: {Origin: 'https://evil.example', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf},
      body: JSON.stringify({kind: 'reload'}),
    });
    assert.equal(badOrigin.status, 403);

    const badCsrf = await fetch(`${portal.desktopUrl}remote/input`, {
      method: 'POST',
      headers: {Origin: `http://127.0.0.1:${portal.port}`, 'Content-Type': 'application/json', 'X-CSRF-Token': 'wrong'},
      body: JSON.stringify({kind: 'reload'}),
    });
    assert.equal(badCsrf.status, 403);

    // Valid Origin (including trycloudflare.com) + CSRF dispatches cleanly
    const okInput = await fetch(`${portal.desktopUrl}remote/input`, {
      method: 'POST',
      headers: {Origin: 'https://jd-test.trycloudflare.com', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf},
      body: JSON.stringify({kind: 'mouse', type: 'mousePressed', x: 320, y: 240, button: 'left', buttons: 1}),
    });
    assert.equal(okInput.status, 200);
    assert.equal(receivedInputs.length, 1);
    assert.equal(receivedInputs[0].type, 'mousePressed');

    // GET /remote/state reflects bridge state
    const stRes = await fetch(`${portal.desktopUrl}remote/state`);
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.pageHost, 'wl.jdl.com');
    assert.equal(st.stage, 'remote_browser');
  } finally {
    await portal.close();
  }
});

test('action-manager browserFlow with remote tunnel attaches portal, streams CDP, auto-closes Chrome on sign-in, and verifies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-remote-browser-'));
  const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
  let firstLockCheck = true;
  let chromeClosed = false;
  let closeBrowserCalls = 0;
  let triggerSignedIn = null;
  let triggerManualFinish = null;

  const manager = createActionManager({
    engine,
    pollMs: 10,
    tabPollMs: 10,
    portalGraceMs: 60,
    startTunnel: () => ({
      ready: Promise.resolve({url: 'https://jd-portal-live.trycloudflare.com', host: 'jd-portal-live.trycloudflare.com'}),
      stop() {},
    }),
    loadWebConfig: async () => ({
      portal: {portalUrl: 'https://wl.jdl.com/express-query/waybill', portalLoginUrl: 'https://wl.jdl.com/login?ReturnUrl=1'},
      send: {url: 'https://www.jdl.com/send'},
      allowedOrigins: ['https://wl.jdl.com', 'https://logistics-center.jdl.com'],
    }),
    launchGui: opts => {
      assert.equal(opts.allowHeadlessFallback, true);
      return {debugPort: 45888, pid: 123};
    },
    startRemoteBridge: ({debugPort, onSignedIn, onManualFinish}) => {
      assert.equal(debugPort, 45888);
      triggerSignedIn = onSignedIn;
      triggerManualFinish = onManualFinish;
      return {
        async start() { return true; },
        async waitForFrame() { return null; },
        async dispatchInput() { return {ok: true}; },
        async closeBrowser() {
          closeBrowserCalls += 1;
          chromeClosed = true;
          return true;
        },
        state() { return {connected: true, seq: 1, width: 1280, height: 820, pageHost: 'wl.jdl.com', signedInDetected: chromeClosed}; },
        close() {},
      };
    },
    waitUnlocked: async () => {
      if (firstLockCheck) { firstLockCheck = false; return true; }
      return chromeClosed;
    },
    inspectTabs: async () => [],
    verifyBrowser: async () => ({state: 'signed_in'}),
  });

  try {
    const act = await manager.startLogin({channel: 'jd.portal', tunnel: true});
    assert.ok(act.desktopUrl);
    let snap = await manager.poll(act.actionId, {waitSeconds: 2});
    while (snap.mobileUrlState === 'starting' || !snap.windowOpened) {
      snap = await manager.poll(act.actionId, {waitSeconds: 2});
    }
    assert.equal(snap.mobileUrlState, 'ready');
    assert.ok(snap.mobileUrl.startsWith('https://jd-portal-live.trycloudflare.com/a/'));

    // 1. Passive detector notifies signed_in_detected WITHOUT prematurely yanking Chrome closed!
    triggerSignedIn();
    snap = await manager.poll(act.actionId, {waitSeconds: 2});
    assert.equal(snap.status, 'signed_in_detected');
    assert.equal(closeBrowserCalls, 0);

    // 2. Operator clicks "✓ 我已登入・驗證" -> Browser.close -> verified!
    triggerManualFinish();
    while (!['completed', 'failed'].includes(snap.status)) {
      snap = await manager.poll(act.actionId, {waitSeconds: 3});
    }
    assert.equal(snap.status, 'completed', snap.message);
    assert.equal(closeBrowserCalls, 1);
    assert.equal((await engine.sessions.assessChannels())['jd.portal'].active, true);
  } finally {
    await manager.shutdown();
    await rm(dir, {recursive: true, force: true});
  }
});

test('createRemoteBrowserBridge connects to mock CDP WebSocket, acks screencast frames, and dispatches mouse/text/Browser.close', async () => {
  const sentCmds = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      setTimeout(() => this.emit('open', {}), 5);
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    emit(ev, data) {
      for (const fn of this.listeners.get(ev) || []) fn(data);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      sentCmds.push(msg);
      if (msg.method === 'Page.startScreencast') {
        this.emit('message', {data: JSON.stringify({id: msg.id, result: {}})});
        setTimeout(() => {
          this.emit('message', {
            data: JSON.stringify({
              method: 'Page.screencastFrame',
              params: {
                data: Buffer.from('jpeg-frame-bytes').toString('base64'),
                sessionId: 42,
                metadata: {deviceWidth: 1280, deviceHeight: 820},
              },
            }),
          });
        }, 5);
      } else {
        this.emit('message', {data: JSON.stringify({id: msg.id, result: {}})});
      }
    }
    close() {
      this.emit('close', {});
    }
  }

  const bridge = createRemoteBrowserBridge({
    debugPort: 45901,
    channel: 'jd.portal',
    fetchImpl: async () => ({
      ok: true,
      json: async () => [{id: 'p1', type: 'page', url: 'https://wl.jdl.com/login', webSocketDebuggerUrl: 'ws://127.0.0.1:45901/devtools/page/p1'}],
    }),
    WebSocketImpl: FakeWebSocket,
  });

  try {
    assert.equal(await bridge.start(), true);
    const frame = await bridge.waitForFrame(0, 1000);
    assert.ok(frame);
    assert.equal(frame.seq, 1);
    assert.equal(frame.bytes.toString(), 'jpeg-frame-bytes');
    assert.ok(sentCmds.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 42));

    await bridge.dispatchInput({kind: 'mouse', type: 'mousePressed', x: 100, y: 200, button: 'left', buttons: 1});
    assert.ok(sentCmds.some(c => c.method === 'Input.dispatchMouseEvent' && c.params.x === 100 && c.params.y === 200));

    await bridge.dispatchInput({kind: 'text', text: '91234567'});
    assert.ok(sentCmds.some(c => c.method === 'Input.insertText' && c.params.text === '91234567'));

    assert.equal(await bridge.closeBrowser(), true);
    assert.ok(sentCmds.some(c => c.method === 'Browser.close'));
  } finally {
    bridge.close();
  }
});

test('probeMacKeychainSession detects Background SSH session and launchChrome refuses to wipe Keychain cookies', () => {
  const bg = probeMacKeychainSession({platform: 'darwin', execFileSyncImpl: () => 'Background\n'});
  assert.deepEqual(bg, {ok: false, session: 'Background'});
  const aqua = probeMacKeychainSession({platform: 'darwin', execFileSyncImpl: () => 'Aqua\n'});
  assert.deepEqual(aqua, {ok: true, session: 'Aqua'});
  assert.throws(() => launchChrome({
    profile: '/tmp/cmcp-kc-guard',
    allowedOrigins: ['https://wl.jdl.com'],
    platform: 'darwin',
    checkKeychainSession: true,
    execFileSyncImpl: () => 'Background\n',
    spawnImpl: () => { throw new Error('should_not_spawn'); },
  }), {code: 'macos_keychain_session_required'});
});

