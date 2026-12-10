import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {createServer, request as httpRequest} from 'node:http';
import {hostname, tmpdir} from 'node:os';
import {join} from 'node:path';
import {createActionManager} from '../src/auth/action-manager.mjs';
import {
  CREDENTIAL_CSP,
  allowHost,
  allowOrigin,
  isQuickTunnelOrigin,
  startCloudflaredTunnel,
  startCredentialPortal,
  startLocalActionPortal,
} from '../src/auth/portal.mjs';
import {
  detectSignedInTab,
  guiChromeArgs,
  hasInteractiveDisplay,
  inspectCdpTabs,
  launchChromeGui,
} from '../src/browser/cdp.mjs';
import {
  VALID_APPROVAL_MODES,
  applyConfigSet,
  createDefaultConfig,
  maskedConfigView,
  validateConfig,
} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {withLocalLock} from '../src/core/locks.mjs';
import {runDoctor} from '../src/setup/doctor.mjs';
import {probeDeps, resolveBrewPath, setupEnsureDeps} from '../src/setup/ensure-deps.mjs';
import {buildHostSnippet} from '../src/setup/host-setup.mjs';

function httpCall(port, {method = 'GET', path = '/', host = `127.0.0.1:${port}`, origin = null, body = null, contentType = 'application/x-www-form-urlencoded'} = {}) {
  return new Promise((resolve, reject) => {
    const headers = {Host: host};
    if (origin) headers.Origin = origin;
    if (body != null) {
      headers['Content-Type'] = contentType;
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = httpRequest({host: '127.0.0.1', port, method, path, headers}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// --- 1. Locks ---

test('withLocalLock: FIFO in-process queueing, atomic owner.json, token-checked release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-locks-'));
  try {
    const order = [];
    let observedOwner = null;
    const p1 = withLocalLock(dir, 'state', async () => {
      order.push('start-1');
      observedOwner = JSON.parse(await readFile(join(dir, 'locks', 'state.lock', 'owner.json'), 'utf8'));
      await new Promise(r => setTimeout(r, 30));
      order.push('end-1');
      return 1;
    });
    const p2 = withLocalLock(dir, 'state', async () => {
      order.push('start-2');
      order.push('end-2');
      return 2;
    });
    const p3 = withLocalLock(dir, 'state', async () => {
      order.push('start-3');
      order.push('end-3');
      return 3;
    });
    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results, [1, 2, 3]);
    assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
    assert.equal(observedOwner.pid, process.pid);
    assert.equal(observedOwner.host, hostname());
    assert.ok(typeof observedOwner.token === 'string' && observedOwner.token.length >= 16);
    assert.ok(Date.parse(observedOwner.acquiredAt) > 0);

    // Token-checked release: if owner.json token was replaced by another holder, releasing must NOT remove lockDir.
    const lockDir = join(dir, 'locks', 'state.lock');
    await withLocalLock(dir, 'state', async () => {
      await writeFile(join(lockDir, 'owner.json'), JSON.stringify({pid: process.pid, host: hostname(), token: 'different-token', acquiredAt: new Date().toISOString()}));
    });
    const st = await stat(lockDir);
    assert.ok(st.isDirectory(), 'lockDir preserved when token does not match');
    await rm(lockDir, {recursive: true, force: true});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('withLocalLock: waitMs=0 fails immediately with lock_busy, wait/retry succeeds once released', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-locks-wait-'));
  try {
    const lockDir = join(dir, 'locks', 'state.lock');
    await mkdir(lockDir, {recursive: true});
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: 'external-holder',
      acquiredAt: new Date().toISOString(),
    }));

    await assert.rejects(
      () => withLocalLock(dir, 'state', async () => 'nope', {waitMs: 0}),
      {code: 'lock_busy', lock: 'state'},
    );

    // Release after 40ms while contender waits up to 500ms
    setTimeout(() => { rm(lockDir, {recursive: true, force: true}).catch(() => {}); }, 40);
    const out = await withLocalLock(dir, 'state', async () => 'acquired', {waitMs: 500});
    assert.equal(out, 'acquired');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('withLocalLock: dead-PID reclamation and foreign-host guard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-locks-reclaim-'));
  try {
    const lockDir = join(dir, 'locks', 'chrome.lock');
    await mkdir(lockDir, {recursive: true});
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
      pid: 99999999,
      host: hostname(),
      token: 'dead-holder',
      acquiredAt: new Date().toISOString(),
    }));

    const reclaimed = await withLocalLock(dir, 'chrome', async () => 'reclaimed', {
      isAlive: pid => pid === process.pid,
      waitMs: 200,
    });
    assert.equal(reclaimed, 'reclaimed');

    // Foreign host lock (not stale) must reject with lock_held_by_foreign_host
    await mkdir(lockDir, {recursive: true});
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
      pid: 12345,
      host: 'other-shop-mac.local',
      token: 'foreign-holder',
      acquiredAt: new Date().toISOString(),
    }));
    await assert.rejects(
      () => withLocalLock(dir, 'chrome', async () => 'nope', {waitMs: 200}),
      {code: 'lock_held_by_foreign_host'},
    );
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

// --- 2. CDP GUI preferences, display guard & passive tab inspection ---

test('cdp: GUI Preferences includes autosignin/exited_cleanly, headless Linux display guard, passive CDP tabs', async () => {
  assert.equal(hasInteractiveDisplay('darwin', {}), true);
  assert.equal(hasInteractiveDisplay('win32', {}), true);
  assert.equal(hasInteractiveDisplay('linux', {}), false);
  assert.equal(hasInteractiveDisplay('linux', {DISPLAY: ':0'}), true);
  assert.equal(hasInteractiveDisplay('linux', {WAYLAND_DISPLAY: 'wayland-0'}), true);

  const dir = await mkdtemp(join(tmpdir(), 'cmcp-cdp-gui-'));
  try {
    const profile = join(dir, 'prof');
    assert.throws(
      () => launchChromeGui({
        profile,
        url: 'https://wl.jdl.com/login',
        allowedOrigins: ['https://wl.jdl.com'],
        platform: 'linux',
        env: {},
        binary: 'google-chrome',
        spawnImpl: () => ({unref() {}, on() {}}),
      }),
      {code: 'interactive_browser_unavailable'},
    );

    const spawned = [];
    const launched = launchChromeGui({
      profile,
      url: 'https://wl.jdl.com/login',
      allowedOrigins: ['https://wl.jdl.com'],
      platform: 'linux',
      env: {DISPLAY: ':99'},
      debugPort: 45123,
      binary: 'google-chrome',
      spawnImpl: (...args) => { spawned.push(args); return {pid: 4242, unref() {}, on() {}}; },
    });
    assert.equal(launched.debugPort, 45123);
    assert.equal(launched.pid, 4242);
    assert.ok(launched.args.includes('--remote-debugging-port=45123'));
    assert.ok(launched.args.includes('--remote-debugging-address=127.0.0.1'));
    assert.equal(guiChromeArgs(profile, 'https://wl.jdl.com/login', ['https://wl.jdl.com']).some(a => /remote-debugging/.test(a)), false);

    const prefs = JSON.parse(await readFile(join(profile, 'Default', 'Preferences'), 'utf8'));
    assert.equal(prefs.credentials_enable_service, false);
    assert.equal(prefs.credentials_enable_autosignin, false);
    assert.equal(prefs.profile.exited_cleanly, true);
    assert.equal(prefs.profile.exit_type, 'Normal');

    // Passive /json/list reader
    const cdpSrv = createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify([
          {id: 'bg-1', type: 'service_worker', url: 'https://wl.jdl.com/sw.js'},
          {id: 'tab-1', type: 'page', url: 'https://wl.jdl.com/express-query/waybill', title: 'Portal'},
        ]));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise(resolve => cdpSrv.listen(0, '127.0.0.1', resolve));
    try {
      const {port} = cdpSrv.address();
      const tabs = await inspectCdpTabs(port);
      assert.equal(tabs.length, 1);
      assert.equal(tabs[0].url, 'https://wl.jdl.com/express-query/waybill');
      assert.equal(detectSignedInTab(tabs, new Set(), {channel: 'jd.portal'}), true);
      assert.equal(detectSignedInTab([{id: 't1', url: 'https://wl.jdl.com/login?ReturnUrl=x'}], new Set(), {channel: 'jd.portal'}), false);
    } finally {
      await new Promise(resolve => cdpSrv.close(resolve));
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

// --- 3. Portal security hardening ---

test('portal: Origin validation on POST & /jcap/*, HEAD non-consuming, isQuickTunnelOrigin, allowHost', async () => {
  assert.equal(isQuickTunnelOrigin('https://quiet-river-1234.trycloudflare.com'), true);
  assert.equal(isQuickTunnelOrigin('http://quiet-river-1234.trycloudflare.com'), false);
  assert.equal(isQuickTunnelOrigin('https://evil.example.com'), false);
  assert.equal(isQuickTunnelOrigin('https://sub.quiet-river.trycloudflare.com'), false);

  assert.equal(allowHost('127.0.0.1:4321', 4321, ''), true);
  assert.equal(allowHost('localhost:4321', 4321, ''), true);
  assert.equal(allowHost('127.0.0.1:9999', 4321, ''), false);
  assert.equal(allowHost('cool-cat.trycloudflare.com', 4321, 'https://cool-cat.trycloudflare.com'), true);
  assert.equal(allowOrigin('https://evil.example', 4321, 'https://cool-cat.trycloudflare.com'), false);
  assert.equal(allowOrigin('https://cool-cat.trycloudflare.com', 4321, 'https://cool-cat.trycloudflare.com'), true);

  let proxyCalls = 0;
  const portal = await startCredentialPortal({
    title: 'Security Test',
    carrier: 'jd',
    fetchImpl: async () => {
      proxyCalls += 1;
      return new Response(JSON.stringify({ok: true}), {status: 200, headers: {'content-type': 'application/json'}});
    },
  });
  try {
    const credStage = portal.setStage('credentials');
    // HEAD returns 200 with security headers and does NOT consume or mutate stage
    const headRes = await httpCall(portal.port, {method: 'HEAD', path: portal.pathPrefix});
    assert.equal(headRes.status, 200);
    assert.equal(headRes.text, '');
    assert.equal(headRes.headers['content-security-policy'], CREDENTIAL_CSP);
    assert.equal(headRes.headers['cache-control'], 'no-store');
    assert.equal(headRes.headers['x-frame-options'], 'DENY');

    const getRes = await httpCall(portal.port, {path: portal.pathPrefix});
    assert.equal(getRes.status, 200);
    const csrf = /name="csrf" value="([0-9a-f]{64})"/.exec(getRes.text)[1];

    // Mismatched Origin on POST is rejected with 403 WITHOUT consuming stage
    const badPost = await httpCall(portal.port, {
      method: 'POST',
      path: `${portal.pathPrefix}submit/credentials`,
      origin: 'https://evil.attacker.example',
      body: `csrf=${csrf}&account=user1&secret=pass1`,
    });
    assert.equal(badPost.status, 403);

    // Random trycloudflare Origin rejected before tunnel is registered
    const unregTunnelPost = await httpCall(portal.port, {
      method: 'POST',
      path: `${portal.pathPrefix}submit/credentials`,
      origin: 'https://other-host.trycloudflare.com',
      body: `csrf=${csrf}&account=user1&secret=pass1`,
    });
    assert.equal(unregTunnelPost.status, 403);

    // Register active quick tunnel host -> matching tunnel Origin succeeds!
    portal.allowHost('active-tunnel-99.trycloudflare.com');
    const goodTunnelPost = await httpCall(portal.port, {
      method: 'POST',
      path: `${portal.pathPrefix}submit/credentials`,
      host: 'active-tunnel-99.trycloudflare.com',
      origin: 'https://active-tunnel-99.trycloudflare.com',
      body: `csrf=${csrf}&account=user1&secret=pass1`,
    });
    assert.equal(goodTunnelPost.status, 303);
    assert.equal((await credStage.promise).account, 'user1');

    // JCap proxy route rejects mismatched Origin with 403
    portal.setStage('captcha', {
      captcha: {
        sid: 'S1',
        account: 'u1',
        jcap: {
          scriptUrl: 'https://jcap.example.test/app.js',
          proxyHost: 'jcap.example.test',
          proxyPathPrefix: '/cgi-bin/',
        },
      },
    });
    const badProxy = await httpCall(portal.port, {
      method: 'POST',
      path: `${portal.pathPrefix}jcap/cgi-bin/check`,
      origin: 'https://evil.example',
      body: 'x=1',
    });
    assert.equal(badProxy.status, 403);
    assert.equal(proxyCalls, 0);

    const goodProxy = await httpCall(portal.port, {
      method: 'POST',
      path: `${portal.pathPrefix}jcap/cgi-bin/check`,
      origin: `http://127.0.0.1:${portal.port}`,
      body: 'x=1',
    });
    assert.equal(goodProxy.status, 200);
    assert.equal(proxyCalls, 1);
  } finally {
    await portal.close();
  }

  // startLocalActionPortal also enforces HEAD non-mutating and POST Origin check
  let polled = 0;
  const localPortal = await startLocalActionPortal({
    mode: 'sf_qr',
    onPoll: async () => { polled += 1; return {done: false}; },
  });
  try {
    const p = new URL(localPortal.url).pathname;
    const headStatus = await httpCall(localPortal.port, {method: 'HEAD', path: `${p}status`});
    assert.equal(headStatus.status, 200);
    assert.equal(polled, 0, 'HEAD /status must not trigger onPoll');
    const badSubmit = await httpCall(localPortal.port, {
      method: 'POST',
      path: `${p}submit`,
      origin: 'https://evil.example',
      body: 'csrf=abc',
    });
    assert.equal(badSubmit.status, 403);
  } finally {
    await localPortal.close();
  }
});

// --- 4. Action Manager: poll defaults, tunnel grace period, tunnelReason, passive CDP, monthlyCheck ---

test('action-manager: poll defaults to 15s, accepts waitSeconds, keeps tunnel alive during grace period, sets tunnelReason', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-act-parity-'));
  const engine = new CourierEngine({
    dataDir: dir,
    config: {...createDefaultConfig(), jd: {defaultPayMethod: 'sender', monthlyAccount: 'JD0001', bookChannel: 'auto'}},
  });

  const tunnelEvents = [];
  let portalCurrent = null;
  let portalClosedAt = 0;
  let tunnelStoppedAt = 0;
  const fakePortal = async () => ({
    port: 6100,
    desktopUrl: 'http://127.0.0.1:6100/a/abc/',
    pathPrefix: '/a/abc/',
    allowHost() {},
    setPublicOrigin() {},
    setStage(name) {
      let resolve;
      const promise = new Promise(res => { resolve = res; });
      portalCurrent = {name, resolve};
      return {promise};
    },
    setTerminal() {},
    async close() { portalClosedAt = Date.now(); },
  });

  const manager = createActionManager({
    engine,
    startPortal: fakePortal,
    portalGraceMs: 120,
    startTunnel: () => {
      tunnelEvents.push('started');
      return {
        ready: Promise.resolve({url: 'https://grace-test.trycloudflare.com', host: 'grace-test.trycloudflare.com'}),
        stop() { tunnelStoppedAt = Date.now(); tunnelEvents.push('stopped'); },
      };
    },
    jdLogin: async () => ({state: 'signed_in', channel: 'jd.app'}),
    onJdAppReady: async () => ({ok: true, monthlyAccount: 'JD0001'}),
  });

  try {
    // 1. tunnel: false -> tunnelReason: 'tunnel_disabled'
    const disabled = await manager.startLogin({channel: 'sf.app', tunnel: false});
    assert.equal(disabled.tunnelReason, 'tunnel_disabled');
    // poll(actionId, {waitSeconds: 0}) works (both positional + waitSeconds alias!)
    const immediate = await manager.poll(disabled.actionId, {waitSeconds: 0});
    assert.equal(immediate.actionId, disabled.actionId);
    await manager.cancel({actionId: disabled.actionId});
    portalClosedAt = 0;
    tunnelStoppedAt = 0;

    // 2. jd.app with active tunnel: verify tunnel stays alive during grace period after completion + monthlyCheck attached
    const jdAct = await manager.startLogin({channel: 'jd.app', tunnel: true});
    // Wait for tunnel ready
    const readySnap = await manager.poll(jdAct.actionId, {waitSeconds: 1});
    assert.equal(readySnap.mobileUrlState, 'ready');
    assert.equal(readySnap.tunnelReason, null);

    // Poll without waitSec/waitSeconds defaults to 15s (wakes up immediately when stage completes!)
    const pollPromise = manager.poll(jdAct.actionId);
    setTimeout(() => {
      portalCurrent.resolve({account: 'jduser', secretBuf: Buffer.from('pw123')});
    }, 30);
    let done = await pollPromise;
    while (done.status === 'in_progress') {
      done = await manager.poll(jdAct.actionId, {waitSeconds: 2});
    }
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.result.monthlyCheck, {ok: true, monthlyAccount: 'JD0001'});

    // Tunnel MUST STILL BE ALIVE right after completion (grace period active!)
    assert.equal(tunnelStoppedAt, 0, 'tunnel must not stop immediately on finish');
    assert.equal(portalClosedAt, 0, 'portal must not close immediately on finish');

    // After grace period elapses, both tunnel and portal are closed together
    await new Promise(r => setTimeout(r, 180));
    assert.ok(tunnelStoppedAt > 0, 'tunnel stopped inside grace timer');
    assert.ok(portalClosedAt > 0, 'portal closed inside grace timer');
  } finally {
    await manager.shutdown();
    await rm(dir, {recursive: true, force: true});
  }
});

test('action-manager: tunnelReason reports cloudflared_missing and tunnel_failed accurately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-act-tunnel-reason-'));
  const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
  const fakePortal = async () => ({
    port: 6101, desktopUrl: 'http://127.0.0.1:6101/a/x/', pathPrefix: '/a/x/',
    allowHost() {}, setPublicOrigin() {}, setStage() { return {promise: new Promise(() => {})}; },
    setTerminal() {}, async close() {},
  });

  const missingMgr = createActionManager({
    engine,
    startPortal: fakePortal,
    startTunnel: port => startCloudflaredTunnel({port, spawnImpl: () => { throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'}); }}),
  });
  const failedMgr = createActionManager({
    engine,
    startPortal: fakePortal,
    startTunnel: () => ({ready: Promise.resolve(null), stop() {}}),
  });
  try {
    const a1 = await missingMgr.startLogin({channel: 'sf.app', tunnel: true});
    const s1 = await missingMgr.poll({actionId: a1.actionId, waitSec: 1});
    assert.equal(s1.mobileUrlState, 'unavailable');
    assert.equal(s1.tunnelReason, 'cloudflared_missing');
    await missingMgr.cancel({actionId: a1.actionId});

    const a2 = await failedMgr.startLogin({channel: 'sf.app', tunnel: true});
    const s2 = await failedMgr.poll({actionId: a2.actionId, waitSec: 1});
    assert.equal(s2.mobileUrlState, 'unavailable');
    assert.equal(s2.tunnelReason, 'tunnel_failed');
    await failedMgr.cancel({actionId: a2.actionId});
  } finally {
    await missingMgr.shutdown();
    await failedMgr.shutdown();
    await rm(dir, {recursive: true, force: true});
  }
});

test('action-manager: browserFlow passive CDP tab watcher transitions to signed_in_detected before Chrome quits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-act-cdp-'));
  const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
  let releaseChrome = false;
  let firstLockCheck = true;
  let tabCalls = 0;

  const manager = createActionManager({
    engine,
    pollMs: 10,
    tabPollMs: 10,
    loadWebConfig: async () => ({
      portal: {portalUrl: 'https://wl.jdl.com/express-query/waybill', portalLoginUrl: 'https://wl.jdl.com/login?ReturnUrl=1'},
      send: {url: 'https://www.jdl.com/send'},
      allowedOrigins: ['https://wl.jdl.com', 'https://logistics-center.jdl.com'],
    }),
    launchGui: () => ({debugPort: 45999, pid: 100}),
    waitUnlocked: async () => {
      if (firstLockCheck) { firstLockCheck = false; return true; }
      return releaseChrome;
    },
    inspectTabs: async port => {
      assert.equal(port, 45999);
      tabCalls += 1;
      if (tabCalls === 1) return [{id: 't1', type: 'page', url: 'https://wl.jdl.com/login?ReturnUrl=1'}];
      return [{id: 't1', type: 'page', url: 'https://logistics-center.jdl.com/waybill'}];
    },
    verifyBrowser: async () => ({state: 'signed_in'}),
  });
  try {
    const act = await manager.startLogin({channel: 'jd.portal'});
    assert.equal(act.tunnelReason, 'desktop_browser_only');
    let snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    while (snap.status !== 'signed_in_detected') {
      snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    }
    assert.match(snap.message, /Sign-in detected in Chrome/);
    releaseChrome = true;
    while (snap.status !== 'completed') {
      snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    }
    assert.equal(snap.result.signedInDetected, true);
  } finally {
    await manager.shutdown();
    await rm(dir, {recursive: true, force: true});
  }
});

// --- 5. Doctor: masked config, onboarding, nextStep, capabilities, gaps, cups, batch ---

test('doctor: masks sender.phone & monthly accounts (zero raw leakage) and returns onboarding/nextStep/capabilities/gaps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-doctor-'));
  try {
    const rawPhone = '98765432';
    const rawSfAcct = '8529988776';
    const rawJdAcct = 'JD88776655';
    const engine = new CourierEngine({
      dataDir: dir,
      config: {
        ...createDefaultConfig(),
        apiUrl: 'http://worker.local',
        apiKey: 'cmcp_live_secret_token',
        sender: {name: 'Shop Owner', phone: rawPhone, address: 'Kwun Tong Rd 1', district: 'kwun_tong'},
        sf: {monthlyAccount: rawSfAcct, defaultPayWay: 'monthly'},
        jd: {monthlyAccount: rawJdAcct, defaultPayMethod: 'sender', bookChannel: 'app'},
      },
      workerFetchImpl: async () => new Response(JSON.stringify({ok: true}), {status: 200}),
    });

    const okProbe = async () => ({
      python3: {ok: true, detail: 'Python 3.12.1', path: 'python3'},
      pillow: {ok: true},
      pypdf: {ok: true},
      rasterizer: {ok: true, engine: 'pypdfium2', available: {pypdfium2: true, pdftoppm: false, sips: false}},
      cloudflared: {ok: true, detail: 'cloudflared 2026', optional: true},
      chrome: {ok: true, path: '/usr/bin/google-chrome'},
    });

    const report = await runDoctor({
      engine,
      runner: async () => ({ok: true, stdout: ''}),
      platform: 'linux',
      env: {DISPLAY: ':0'},
      nodeVersion: '22.14.0',
      detectPrinter: async () => 'Brother_HL',
      probe: okProbe,
      checkCups: async () => ({ok: true, lp: true, lpstat: true}),
      checkWslHostPrint: async () => false,
      batch: {revision: 3, total: 2, queued: 1, uncertain: 1},
      activeActions: [{actionId: 'act_1', channel: 'sf.app', status: 'awaiting_human'}],
    });

    // Zero raw PII / secret leakage in serialized doctor report!
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes(rawPhone), false, 'raw sender phone must never appear in doctor');
    assert.equal(serialized.includes(rawSfAcct), false, 'raw SF monthlyAccount must never appear in doctor');
    assert.equal(serialized.includes(rawJdAcct), false, 'raw JD monthlyAccount must never appear in doctor');
    assert.equal(serialized.includes('cmcp_live_secret_token'), false, 'raw apiKey must never appear in doctor');
    assert.equal(report.config.sender.phone, '****5432');
    assert.equal(report.config.sf.monthlyAccount, '******8776');
    assert.equal(report.config.jd.monthlyAccount, '******6655');

    // Capabilities, onboarding, gaps, nextStep, batch, activeActions
    assert.deepEqual(report.gaps, []);
    assert.equal(report.capabilities.interactiveBrowser, true);
    assert.equal(report.capabilities.physicalPrint, true);
    assert.equal(report.capabilities.cloudflared, true);
    assert.equal(report.capabilities.sfRenderReady, true);
    assert.equal(report.capabilities.jdRenderReady, true);
    assert.equal(report.onboarding.depsReady, true);
    assert.equal(report.onboarding.configReady, true);
    assert.equal(report.onboarding.sfAuthReady, false);
    assert.equal(report.onboarding.printRenderReady, true);
    assert.equal(report.onboarding.physicalPrintReady, true);
    assert.equal(report.onboarding.readyForDryRun, false);
    assert.equal(report.nextStep.tool, 'couriermcp_auth_login');
    assert.deepEqual(report.nextStep.args, {channel: 'sf.app'});
    assert.deepEqual(report.batch, {revision: 3, total: 2, queued: 1, uncertain: 1});
    assert.equal(report.activeActions.length, 1);

    // Headless Linux without DISPLAY -> interactiveBrowser is false
    const headlessReport = await runDoctor({
      engine,
      runner: async () => ({ok: true, stdout: ''}),
      platform: 'linux',
      env: {},
      nodeVersion: '20.11.0',
      detectPrinter: async () => null,
      probe: okProbe,
      checkCups: async () => ({ok: false, lp: false, lpstat: false}),
      checkWslHostPrint: async () => false,
    });
    assert.equal(headlessReport.capabilities.interactiveBrowser, false);
    assert.ok(headlessReport.gaps.some(g => g.code === 'node_too_old'));
    assert.ok(headlessReport.gaps.some(g => g.code === 'cups_missing'));
    assert.ok(headlessReport.gaps.some(g => g.code === 'default_printer_missing'));
    assert.equal(headlessReport.nextStep.tool, '');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

// --- 6. Ensure-deps: node_too_old, Linux cups install, bare chrome PATH lookup, brew on PATH ---

test('ensure-deps: node_too_old blocker, Linux cups apt-get path, bare chrome PATH lookup, brew on PATH', async () => {
  // Bare chrome binary resolved via PATH
  const depsWithPathChrome = await probeDeps({
    runner: async () => ({ok: true, stdout: 'v1'}),
    platform: 'linux',
    chromePath: 'google-chrome',
    env: {PATH: '/custom/bin:/usr/local/bin'},
    exists: p => p === '/custom/bin/google-chrome' || p === '/usr/bin/lp' || p === '/usr/bin/lpstat',
    checkCups: true,
  });
  assert.equal(depsWithPathChrome.chrome.ok, true);
  assert.equal(depsWithPathChrome.chrome.path, '/custom/bin/google-chrome');
  assert.equal(depsWithPathChrome.cups.ok, true);

  // brew resolved via PATH when not in /opt/homebrew or /usr/local
  assert.equal(
    resolveBrewPath({env: {PATH: '/custom/homebrew/bin'}, exists: p => p === '/custom/homebrew/bin/brew'}),
    '/custom/homebrew/bin/brew',
  );

  // node_too_old + Linux cups sudo apt-get install
  const calls = [];
  const runner = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'sudo') return {ok: false, stderr: 'sudo: a password is required'};
    return {ok: true, stdout: 'ok'};
  };
  const out = await setupEnsureDeps({
    runner,
    platform: 'linux',
    nodeVersion: '20.9.0',
    wsl: false,
    probe: async () => ({
      python3: {ok: true, path: 'python3'},
      pillow: {ok: true},
      pypdf: {ok: true},
      rasterizer: {ok: true, engine: 'pypdfium2'},
      cloudflared: {ok: true},
      chrome: {ok: true, path: '/usr/bin/google-chrome'},
      cups: {ok: false, lp: false, lpstat: false},
    }),
  });
  assert.equal(out.state, 'deps_with_blockers');
  assert.ok(out.blockers.some(b => b.id === 'node_too_old'));
  assert.ok(out.blockers.some(b => b.id === 'cups'));
  assert.ok(calls.includes('sudo -n apt-get install -y cups cups-client'));
});

// --- 7. Config Store: jd.bookChannel, printPreviewDefault, sf.paymentWayCode, sender:null, HK phone, approvalMode ---

test('config-store: jd.bookChannel, printPreviewDefault, sf.paymentWayCode mapping, sender:null, 8-digit HK phone, approvalMode', () => {
  assert.deepEqual([...VALID_APPROVAL_MODES], ['confirm_each', 'batch', 'auto']);
  const base = createDefaultConfig();
  assert.equal(base.printPreviewDefault, true);
  assert.equal(base.jd.bookChannel, 'auto');
  assert.equal(base.sf.paymentWayCode, '1');

  // approvalMode allows 'batch' in local config file, but remains read-only via applyConfigSet
  assert.equal(validateConfig({...base, approvalMode: 'batch'}).approvalMode, 'batch');
  assert.throws(() => applyConfigSet(base, {approvalMode: 'batch'}), {code: 'approval_mode_read_only'});

  // sf.paymentWayCode <-> sf.payMethod / defaultPayWay mapping
  const c1 = applyConfigSet(base, {
    printPreviewDefault: false,
    sf: {paymentWayCode: '4', monthlyAccount: '8520009999'},
    jd: {bookChannel: 'web', monthlyAccount: 'JD99001122'},
    sender: {name: 'Owner', phone: '91234567', address: 'Central'},
  });
  assert.equal(c1.printPreviewDefault, false);
  assert.equal(c1.sf.paymentWayCode, '4');
  assert.equal(c1.sf.defaultPayWay, 'monthly');
  assert.equal(c1.sf.payMethod, 'monthly');
  assert.equal(c1.jd.bookChannel, 'web');

  const c2 = applyConfigSet(c1, {sf: {defaultPayWay: 'receiver'}});
  assert.equal(c2.sf.paymentWayCode, '2');
  assert.equal(c2.sf.payMethod, 'receiver');

  // maskedConfigView masks sender.phone & monthly accounts
  const masked = maskedConfigView(c1);
  assert.equal(masked.sender.phone, '****4567');
  assert.equal(masked.sf.monthlyAccount, '******9999');
  assert.equal(masked.jd.monthlyAccount, '******1122');

  // sender: null clears sender fields
  const cleared = applyConfigSet(c1, {sender: null});
  assert.deepEqual(cleared.sender, {name: '', phone: '', address: '', district: ''});

  // Invalid 8-digit HK phone, invalid bookChannel, invalid paymentWayCode rejected
  assert.throws(() => applyConfigSet(base, {sender: {phone: '12345'}}), {code: 'validation_error', key: 'sender.phone'});
  assert.throws(() => applyConfigSet(base, {jd: {bookChannel: 'invalid'}}), {code: 'validation_error', key: 'jd.bookChannel'});
  assert.throws(() => applyConfigSet(base, {sf: {paymentWayCode: '9'}}), {code: 'validation_error', key: 'sf.paymentWayCode'});
});

// --- 8. Host Setup: wsl generator ---

test('host-setup: wsl snippet generates wsl.exe stdio config', () => {
  const snippet = buildHostSnippet('wsl', {wslDistro: 'Ubuntu', wslNodePath: '/usr/bin/node', wslBinPath: '/home/operator/couriermcp/bin/couriermcp.mjs'});
  assert.equal(snippet.format, 'json');
  assert.equal(snippet.entry.mcpServers.couriermcp.command, 'wsl.exe');
  assert.deepEqual(snippet.entry.mcpServers.couriermcp.args, [
    '-d',
    'Ubuntu',
    '--exec',
    '/usr/bin/node',
    '/home/operator/couriermcp/bin/couriermcp.mjs',
    'mcp',
  ]);
  assert.deepEqual(snippet.npxEntry.mcpServers.couriermcp.args, [
    '-d',
    'Ubuntu',
    '--exec',
    'npx',
    '-y',
    '@couriermcp/client',
    'mcp',
  ]);
});
