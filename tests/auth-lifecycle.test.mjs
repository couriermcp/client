import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createActionManager, MAX_POLL_WAIT_SEC} from '../src/auth/action-manager.mjs';
import {CREDENTIAL_CSP, startCloudflaredTunnel, startCredentialPortal} from '../src/auth/portal.mjs';
import {AUTH_CHANNELS, UNRECORDED} from '../src/auth/session-store.mjs';
import {fillLocalTemplate} from '../src/auth/sf-app-auth.mjs';
import {guiChromeArgs, launchChromeGui} from '../src/browser/cdp.mjs';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';

const json = (data, init = {}) => new Response(JSON.stringify(data), {status: 200, ...init, headers: {'content-type': 'application/json', ...(init.headers || {})}});
const MOBILE = '91234567';
const PASSWORD = 'pw-Secret-Example-1';
const QR = 'ABCDEF0123456789ABCDEF0123456789';
const local = name => ({$local: name});
const MEMBER_HEADERS = {memberId: local('memberId'), mobile: local('mobile'), memNo: local('memNo'), carrier: '852'};
const TEMPLATES = {
  login_password: {path: 'login_password', body: {type: '2', mobile: local('mobile'), password: local('passwordCipher')}, headers: {}, success: {flag: 'success'}, extract: {memberId: ['obj.memberId'], memNo: ['obj.memNo']}},
  query_user: {path: 'query_user', body: {memberId: local('memberId')}, headers: {memberId: local('memberId'), mobile: local('mobile'), carrier: '852'}, success: {flag: 'success'}, extract: {memNo: ['obj.memNo']}},
  qr_scan: {path: 'qr_scan', body: {token: local('qrToken'), channelCode: 'HTM'}, headers: MEMBER_HEADERS, success: {flag: 'success', code: 0}, extract: {}},
  qr_confirm: {path: 'qr_confirm', body: {token: local('qrToken'), channelCode: 'HTM', memid: local('memberId'), memNo: local('memNo'), mobile: local('mobile')}, headers: MEMBER_HEADERS, success: {flag: 'success', code: 0}, extract: {}},
};

/** Fake Worker (templates + signing) and fake SF carrier; both record what they saw. */
function sfFakes({confirmOk = true} = {}) {
  const worker = [];
  const carrier = [];
  const workerFetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    worker.push({path, raw: String(init.body || '')});
    if (path === '/v1/sf/app/auth/bootstrap') {
      return json({ok: true, state: 'sf_app_bootstrap', saltBody: 'salt-body', passwordKey: {key: '0123456789abcdef', iv: 'fedcba9876543210'}, jsbundle: 'j'.repeat(32), clientVersion: '3.14.0'});
    }
    if (path === '/v1/sf/app/auth/sign') return json({ok: true, state: 'sf_app_signed', encryptMD5: 'a'.repeat(32), sytToken: 'a'.repeat(32), mediaCode: 'AndroidML'});
    if (path === '/v1/sf/app/request/prepare') {
      const spec = TEMPLATES[body.stage];
      return json({ok: true, action: 'sf_app_request', stage: body.stage, request: {url: `https://app.sf-express.com/fake/${spec.path}`, bodyTemplate: spec.body, headerTemplate: spec.headers}, success: spec.success, extract: spec.extract});
    }
    if (path === '/v1/sf/auth/qr/prepare') {
      const check = body.stage === 'loginCheck';
      return json({ok: true, action: 'http_request', request: {id: body.stage, method: 'GET', url: `https://htm.sf-express.com/${check ? 'loginCheck?rememberMe=true' : 'getqrcode'}`, authChannel: check ? 'sf.qr_poll' : 'sf.none'}});
    }
    return json({ok: false, error: {code: 'validation_error', message: path}}, {status: 404});
  };
  const carrierFetch = async (url, init = {}) => {
    const {pathname} = new URL(url);
    carrier.push({pathname, body: String(init.body || ''), headers: init.headers || {}});
    if (pathname.endsWith('/login_password')) return json({success: true, obj: {memberId: 'M-778899', memNo: 'N-445566'}});
    if (pathname.endsWith('/query_user')) return json({success: true, obj: {memNo: 'N-445566'}});
    if (pathname.endsWith('/qr_scan')) return json({success: true, code: 0});
    if (pathname.endsWith('/qr_confirm')) return json({success: confirmOk, code: confirmOk ? 0 : 7});
    if (pathname === '/getqrcode') return json({ok: true}, {headers: {'set-cookie': `HTMSESSION=${QR}; Path=/`}});
    if (pathname === '/loginCheck') return json({result: {status: 3}}, {headers: {'set-cookie': 'loginUser=SENTINEL_RENEWED_COOKIE; Path=/; Max-Age=604800'}});
    return json({success: false}, {status: 404});
  };
  return {worker, carrier, workerFetch, carrierFetch};
}

async function shop(fakes = sfFakes()) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-auth-'));
  const engine = new CourierEngine({
    dataDir, config: {...createDefaultConfig(), apiUrl: 'http://127.0.0.1:8787', apiKey: 'cmcp_live_testkey'},
    workerFetchImpl: fakes.workerFetch, fetchImpl: fakes.carrierFetch,
  });
  return {dataDir, engine, fakes};
}

test('auth status tracks all 5 channels with session_expires_at or "unrecorded"', async () => {
  const ctx = await shop();
  try {
    const {channels} = await ctx.engine.authStatus();
    assert.deepEqual(Object.keys(channels), [...AUTH_CHANNELS]);
    for (const view of Object.values(channels)) {
      assert.equal(view.active, false);
      assert.equal(view.session_expires_at, UNRECORDED);
    }
    const until = Date.now() + 3 * 86400000;
    await ctx.engine.sessions.saveSession('jd.app', {a2: 'A2_SENTINEL', expiresAt: until});
    await mkdir(ctx.engine.sessions.paths.chromePortalProfile, {recursive: true});
    await ctx.engine.sessions.markBrowserChannel('jd.portal', 'signed_in');
    const after = (await ctx.engine.authStatus()).channels;
    assert.equal(after['jd.app'].session_expires_at, new Date(until).toISOString());
    assert.equal(after['jd.portal'].active, true);
    assert.equal(after['jd.web_send'].active, false, 'no profile, no session');
    await assert.rejects(ctx.engine.sessions.markBrowserChannel('jd.app', 'signed_in'), /channel|validation/);
    await assert.rejects(ctx.engine.authStatus({channel: 'sf.nope'}), {code: 'validation_error'});
    assert.ok((await ctx.engine.getStatus()).channels['sf.app']);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('sf.app Option B-1 login: password and mobile go only to SF, never to the Worker', async () => {
  const ctx = await shop();
  try {
    const {loginSfApp} = await import('../src/auth/sf-app-auth.mjs');
    const out = await loginSfApp({engine: ctx.engine, mobile: MOBILE, password: Buffer.from(PASSWORD)});
    assert.deepEqual(out, {state: 'signed_in', channel: 'sf.app', session_expires_at: UNRECORDED});
    const saved = await ctx.engine.sessions.getSession('sf.app');
    assert.equal(saved.memberId, 'M-778899');
    const workerText = ctx.fakes.worker.map(call => call.raw).join('\n');
    for (const secret of [PASSWORD, MOBILE, 'M-778899']) assert.equal(workerText.includes(secret), false, secret);
    const login = ctx.fakes.carrier.find(call => call.pathname.endsWith('/login_password'));
    assert.equal(login.body.includes(PASSWORD), false, 'only the cipher reaches SF');
    assert.match(JSON.parse(login.body).password, /^[0-9a-f]{32,}$/);
    assert.equal(login.headers.sytToken, 'a'.repeat(32));
    await assert.rejects(loginSfApp({engine: ctx.engine, mobile: '123', password: 'x'}), {code: 'validation_error'});
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('silent sf.website renew rides on sf.app; an expired sf.app is sf_app_login_required', async () => {
  const ctx = await shop();
  try {
    await assert.rejects(ctx.engine.authRenew({channel: 'sf.website'}), err => err.code === 'sf_app_login_required' && err.requiredChannel === 'sf.app');
    await ctx.engine.sessions.saveSession('sf.app', {memberId: 'M-778899', mobile: MOBILE, deviceId: 'dev12345678', expiresAt: Date.now() - 1000});
    await assert.rejects(ctx.engine.authRenew({channel: 'sf.website'}), {code: 'sf_app_login_required'});

    await ctx.engine.sessions.saveSession('sf.app', {memberId: 'M-778899', mobile: MOBILE, deviceId: 'dev12345678', expiresAt: null});
    const out = await ctx.engine.authRenew({channel: 'sf.website'});
    assert.equal(out.state, 'renewed');
    assert.equal((await ctx.engine.sessions.assessChannels())['sf.website'].active, true);
    assert.deepEqual(ctx.fakes.carrier.map(call => call.pathname.split('/').pop().split('?')[0]), ['query_user', 'getqrcode', 'qr_scan', 'qr_confirm', 'loginCheck']);
    const confirm = JSON.parse(ctx.fakes.carrier.find(call => call.pathname.endsWith('/qr_confirm')).body);
    assert.deepEqual(confirm, {token: QR, channelCode: 'HTM', memid: 'M-778899', memNo: 'N-445566', mobile: MOBILE});
    const workerText = ctx.fakes.worker.map(call => call.raw).join('\n');
    for (const secret of [QR, MOBILE, 'M-778899', 'N-445566', 'SENTINEL_RENEWED_COOKIE']) assert.equal(workerText.includes(secret), false, secret);
    assert.equal(ctx.engine.sessions.getEphemeral('sf.htmsession'), null, 'QR session is cleared');

    const all = await ctx.engine.authRenew();
    assert.equal(all.state, 'renew_done');
    assert.deepEqual(all.results.slice(0, 3).map(row => [row.channel, row.state]), [['sf.app', 'session_valid'], ['sf.website', 'session_valid'], ['jd.app', 'login_required']]);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('renew stops at a refused confirm without touching the website cookies', async () => {
  const ctx = await shop(sfFakes({confirmOk: false}));
  try {
    await ctx.engine.sessions.saveSession('sf.app', {memberId: 'M-778899', memNo: 'N-445566', mobile: MOBILE, deviceId: 'dev12345678'});
    const out = await ctx.engine.authRenew({channel: 'sf.website'});
    assert.deepEqual([out.state, out.step], ['needs_attention', 'qr_confirm']);
    assert.equal((await ctx.engine.sessions.assessChannels())['sf.website'].active, false);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('fillLocalTemplate refuses a missing local value', () => {
  assert.deepEqual(fillLocalTemplate({a: {$local: 'x'}, b: 'k'}, {x: 1}), {a: '1', b: 'k'});
  assert.throws(() => fillLocalTemplate({a: {$local: 'y'}}, {}), {code: 'sf_app_field_missing'});
});

// --- credential portal ---

function httpCall(port, {method = 'GET', path, host = `127.0.0.1:${port}`, body = null, contentType = 'application/x-www-form-urlencoded'}) {
  return new Promise((resolve, reject) => {
    const req = request({host: '127.0.0.1', port, method, path, headers: {Host: host, ...(body ? {'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body)} : {})}}, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, text}));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('credential portal: 256-bit nonce path, script-src none CSP, per-stage single-use CSRF, Host allowlist', async () => {
  const portal = await startCredentialPortal({title: 'Test'});
  try {
    assert.match(portal.desktopUrl, /^http:\/\/127\.0\.0\.1:\d+\/a\/[0-9a-f]{64}\/$/);
    const prefix = portal.pathPrefix;
    const {promise} = portal.setStage('credentials');
    const page = await httpCall(portal.port, {path: prefix});
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-security-policy'], CREDENTIAL_CSP);
    assert.match(CREDENTIAL_CSP, /script-src 'none'/);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.doesNotMatch(page.text, /<script/i);
    const csrf = /name="csrf" value="([0-9a-f]{64})"/.exec(page.text)[1];

    assert.equal((await httpCall(portal.port, {path: '/a/wrong/'})).status, 404);
    assert.equal((await httpCall(portal.port, {path: prefix, host: 'evil.example'})).status, 404, 'DNS-rebinding Host refused');
    const bad = await httpCall(portal.port, {method: 'POST', path: `${prefix}submit/credentials`, body: `csrf=${'0'.repeat(64)}&account=${MOBILE}&secret=x`});
    assert.equal(bad.status, 403);
    const ok = await httpCall(portal.port, {method: 'POST', path: `${prefix}submit/credentials`, body: `csrf=${csrf}&account=${MOBILE}&secret=${PASSWORD}`});
    assert.equal(ok.status, 303);
    const fields = await promise;
    assert.equal(fields.account, MOBILE);
    assert.ok(Buffer.isBuffer(fields.secretBuf));
    assert.equal(fields.secretBuf.toString(), PASSWORD);
    const replay = await httpCall(portal.port, {method: 'POST', path: `${prefix}submit/credentials`, body: `csrf=${csrf}&account=${MOBILE}&secret=again`});
    assert.equal(replay.status, 400, 'a used stage token is gone');

    const sms = portal.setStage('sms');
    const smsPage = await httpCall(portal.port, {path: prefix});
    const smsCsrf = /name="csrf" value="([0-9a-f]{64})"/.exec(smsPage.text)[1];
    assert.notEqual(smsCsrf, csrf, 'each stage gets a fresh token');
    portal.allowHost('abc.trycloudflare.com');
    assert.equal((await httpCall(portal.port, {path: prefix, host: 'abc.trycloudflare.com'})).status, 200);
    await httpCall(portal.port, {method: 'POST', path: `${prefix}submit/sms`, body: `csrf=${smsCsrf}&code=123456`});
    assert.equal((await sms.promise).codeBuf.toString(), '123456');
  } finally {
    await portal.close();
  }
});

test('cloudflared tunnel URL is parsed from output; a missing binary resolves null', async () => {
  const {EventEmitter} = await import('node:events');
  const child = Object.assign(new EventEmitter(), {stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { this.killed = true; }});
  const tunnel = startCloudflaredTunnel({port: 1234, spawnImpl: () => child, timeoutMs: 1000});
  child.stderr.emit('data', 'INF |  https://quiet-river-1234.trycloudflare.com  |');
  assert.deepEqual(await tunnel.ready, {url: 'https://quiet-river-1234.trycloudflare.com', host: 'quiet-river-1234.trycloudflare.com'});
  tunnel.stop();
  assert.equal(child.killed, true);
  const missing = startCloudflaredTunnel({port: 1, spawnImpl: () => { throw new Error('ENOENT'); }});
  assert.equal(await missing.ready, null);
});

test('GUI Chrome launch is headed, without remote debugging, and refuses foreign origins', () => {
  const args = guiChromeArgs('/tmp/p', 'https://wl.jdl.com/x', ['https://wl.jdl.com']);
  assert.equal(args.some(arg => /headless|remote-debugging/.test(arg)), false);
  assert.ok(args.includes('https://wl.jdl.com/x'));
  const spawned = [];
  launchChromeGui({profile: '/tmp/p', url: 'https://wl.jdl.com/x', allowedOrigins: ['https://wl.jdl.com'], binary: 'chrome', spawnImpl: (...a) => { spawned.push(a); return {unref() {}, on() {}}; }});
  assert.equal(spawned.length, 1);
  assert.throws(() => launchChromeGui({profile: '/tmp/p', url: 'https://evil.example/', allowedOrigins: ['https://wl.jdl.com'], binary: 'chrome', spawnImpl: () => ({unref() {}, on() {}})}));
});

// --- action manager ---

function fakePortalFactory() {
  const made = [];
  const start = async () => {
    let current = null;
    const portal = {
      port: 4321, desktopUrl: 'http://127.0.0.1:4321/a/n/', pathPrefix: '/a/n/', hosts: [], closed: false, terminal: null,
      allowHost(host) { this.hosts.push(host); },
      setStage(name) {
        let resolve;
        const promise = new Promise(res => { resolve = res; });
        current = {name, resolve};
        return {promise};
      },
      submit(fields) { current.resolve(fields); },
      setTerminal(status) { this.terminal = status; },
      async close() { this.closed = true; },
    };
    made.push(portal);
    return portal;
  };
  return {start, made};
}

test('auth_login returns within 2s, refuses a valid session unless force, and never takes a password via chat', async () => {
  const ctx = await shop();
  const portals = fakePortalFactory();
  const seen = [];
  const manager = createActionManager({
    engine: ctx.engine, startPortal: portals.start,
    startTunnel: () => ({ready: Promise.resolve({url: 'https://quiet-river-1234.trycloudflare.com', host: 'quiet-river-1234.trycloudflare.com'}), stop() {}}),
    sfLogin: async ({engine, mobile, password}) => {
      seen.push({mobile, isBuffer: Buffer.isBuffer(password), text: password.toString(), buf: password});
      await engine.sessions.saveSession('sf.app', {memberId: 'M-1', mobile});
      return {state: 'signed_in'};
    },
  });
  try {
    const started = Date.now();
    const action = await manager.startLogin({channel: 'sf.app', tunnel: true});
    assert.ok(Date.now() - started < 2000);
    assert.match(action.actionId, /^act_[0-9a-f]{24}$/);
    assert.equal(action.desktopUrl, 'http://127.0.0.1:4321/a/n/');
    assert.equal(action.status, 'awaiting_human');
    await assert.rejects(manager.startLogin({channel: 'sf.app'}), {code: 'action_already_running'});

    const withTunnel = await manager.poll({actionId: action.actionId, waitSec: 1});
    assert.equal(withTunnel.mobileUrl, 'https://quiet-river-1234.trycloudflare.com/a/n/');
    assert.deepEqual(portals.made[0].hosts, ['quiet-river-1234.trycloudflare.com']);

    portals.made[0].submit({account: MOBILE, secretBuf: Buffer.from(PASSWORD)});
    let snap = await manager.poll({actionId: action.actionId, waitSec: 2});
    while (snap.status !== 'completed') snap = await manager.poll({actionId: action.actionId, waitSec: 2});
    assert.equal(snap.result.state, 'signed_in');
    assert.equal(snap.result.channel, 'sf.app');
    assert.equal(snap.result.websiteRenew?.state, 'renewed');
    assert.deepEqual(seen.map(row => [row.mobile, row.isBuffer, row.text]), [[MOBILE, true, PASSWORD]]);
    assert.ok(seen[0].buf.every(byte => byte === 0), 'password buffer zeroed after use');
    assert.equal(JSON.stringify(snap).includes(PASSWORD), false);

    await assert.rejects(manager.startLogin({channel: 'sf.app'}), {code: 'session_already_valid'});
    const forced = await manager.startLogin({channel: 'sf.app', force: true});
    assert.equal(forced.status, 'awaiting_human');
    const cancelled = await manager.cancel({actionId: forced.actionId});
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(portals.made[1].terminal, 'cancelled');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(portals.made[1].closed, true);

    await assert.rejects(manager.poll({actionId: action.actionId, waitSec: MAX_POLL_WAIT_SEC + 1}), {code: 'validation_error'});
    await assert.rejects(manager.poll({actionId: action.actionId, waitSec: -1}), {code: 'validation_error'});
    await assert.rejects(manager.poll({actionId: 'act_missing'}), {code: 'action_not_found'});
    await assert.rejects(manager.startLogin({channel: 'sf.nope'}), {code: 'validation_error'});
  } finally {
    await manager.shutdown();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('auth_login sf.website uses standalone QR login when sf.app is inactive, and silently renews when sf.app is active', async () => {
  const ctx = await shop();
  const portals = fakePortalFactory();
  const manager = createActionManager({
    engine: ctx.engine,
    startPortal: portals.start,
    sfRenew: async () => ({state: 'renewed', session_expires_at: 'x'}),
    qrPollMs: 10,
  });
  try {
    // Without sf.app: standalone QR portal flow completes when loginCheck returns status 3
    const qrAction = await manager.startLogin({channel: 'sf.website'});
    assert.ok(qrAction.desktopUrl);
    let snap = await manager.poll({actionId: qrAction.actionId, waitSec: 1});
    while (!['completed', 'failed'].includes(snap.status)) snap = await manager.poll({actionId: qrAction.actionId, waitSec: 1});
    assert.equal(snap.status, 'completed');
    assert.equal(snap.result.channel, 'sf.website');

    // With sf.app active and force:true: silently renews without opening QR portal
    await ctx.engine.sessions.saveSession('sf.app', {memberId: 'M-1', mobile: MOBILE});
    const renewAction = await manager.startLogin({channel: 'sf.website', force: true});
    let rSnap = await manager.poll({actionId: renewAction.actionId, waitSec: 1});
    while (rSnap.status === 'in_progress' || rSnap.status === 'starting') rSnap = await manager.poll({actionId: renewAction.actionId, waitSec: 1});
    assert.equal(rSnap.status, 'completed');
    assert.equal(rSnap.result.state, 'renewed');
  } finally {
    await manager.shutdown();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('jd.portal GUI login waits for ⌘Q (lock appears then disappears) and verifies headlessly', async () => {
  const ctx = await shop();
  const locks = [true, false, false, true];
  const launches = [];
  const manager = createActionManager({
    engine: ctx.engine, pollMs: 5,
    loadWebConfig: async () => ({portal: {portalUrl: 'https://wl.jdl.com/express-query/waybill'}, send: {url: 'https://wl.jdl.com/send'}, allowedOrigins: ['https://wl.jdl.com']}),
    launchGui: options => launches.push(options),
    waitUnlocked: async () => (locks.length > 1 ? locks.shift() : locks[0]),
    verifyBrowser: async channel => ({state: 'signed_in', channel}),
  });
  try {
    const action = await manager.startLogin({channel: 'jd.portal'});
    assert.equal(action.mobileUrlState, 'unavailable');
    let snap = await manager.poll({actionId: action.actionId, waitSec: 1});
    while (!['completed', 'failed'].includes(snap.status)) snap = await manager.poll({actionId: action.actionId, waitSec: 1});
    assert.equal(snap.status, 'completed', snap.message);
    assert.equal(snap.windowOpened, true);
    assert.equal(launches[0].url, 'https://wl.jdl.com/express-query/waybill');
    assert.equal(launches[0].profile, ctx.engine.sessions.paths.chromePortalProfile);
    assert.equal((await ctx.engine.sessions.assessChannels())['jd.portal'].active, true);
  } finally {
    await manager.shutdown();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('cancelling while Chrome is still open ends as verify_pending (quit with ⌘Q, then renew)', async () => {
  const ctx = await shop();
  let calls = 0;
  const manager = createActionManager({
    engine: ctx.engine, pollMs: 5,
    loadWebConfig: async () => ({portal: {portalUrl: 'https://wl.jdl.com/p'}, send: {url: 'https://wl.jdl.com/send'}, allowedOrigins: ['https://wl.jdl.com']}),
    launchGui: () => {},
    waitUnlocked: async () => (calls++ === 0),
    verifyBrowser: async () => ({state: 'signed_in'}),
  });
  try {
    const action = await manager.startLogin({channel: 'jd.web_send'});
    let snap = await manager.poll({actionId: action.actionId, waitSec: 1});
    while (!snap.windowOpened) snap = await manager.poll({actionId: action.actionId, waitSec: 1});
    const done = await manager.cancel({actionId: action.actionId});
    assert.equal(done.status, 'verify_pending');
    assert.deepEqual(done.next, {tool: 'couriermcp_auth_renew', args: {channel: 'jd.web_send'}});
  } finally {
    await manager.shutdown();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('sf.app device mismatch (648) seamlessly transitions to slider -> SMS -> signed_in + sf.website renew', async () => {
  const ctx = await shop();
  const portals = fakePortalFactory();
  const calls = [];
  const manager = createActionManager({
    engine: ctx.engine,
    startPortal: portals.start,
    sfLogin: async () => {
      calls.push('password');
      throw Object.assign(new Error('sf_app_login_rejected'), {code: 'sf_app_login_rejected', carrierCode: '648', carrierMessage: '設備不匹配', deviceId: 'dev_648_test'});
    },
    sfSmsChallenge: async () => {
      calls.push('challenge');
      return {provider: 'geetest4', captchaId: 'a'.repeat(32), language: 'zho-hk'};
    },
    sfSendSms: async ({mobile, sliderProof, deviceId}) => {
      calls.push(['send_sms', mobile, sliderProof.lot_number, deviceId]);
      return {state: 'sms_sent', deviceId};
    },
    sfLoginSms: async ({engine, mobile, smsCode, deviceId}) => {
      calls.push(['login_sms', mobile, smsCode.toString(), deviceId, Buffer.isBuffer(smsCode)]);
      await engine.sessions.saveSession('sf.app', {memberId: 'M-648', mobile, deviceId});
      return {state: 'signed_in', channel: 'sf.app'};
    },
    sfRenew: async () => {
      calls.push('renew_website');
      return {state: 'renewed', channel: 'sf.website', session_expires_at: '2026-12-17T00:00:00.000Z'};
    },
  });
  try {
    const action = await manager.startLogin({channel: 'sf.app'});
    assert.equal(action.stage, 'credentials');
    portals.made[0].submit({account: MOBILE, secretBuf: Buffer.from(PASSWORD)});

    let snap = await manager.poll({actionId: action.actionId, waitSec: 2});
    while (snap.stage !== 'slider') snap = await manager.poll({actionId: action.actionId, waitSec: 2});
    assert.equal(snap.status, 'awaiting_human');

    portals.made[0].submit({lot_number: 'lot1', captcha_output: 'out1', pass_token: 'tok1', gen_time: '123456'});
    while (snap.stage !== 'sms') snap = await manager.poll({actionId: action.actionId, waitSec: 2});
    assert.equal(snap.status, 'awaiting_human');

    const codeBuf = Buffer.from('654321');
    portals.made[0].submit({codeBuf});
    while (snap.status !== 'completed') snap = await manager.poll({actionId: action.actionId, waitSec: 2});
    assert.equal(snap.result.state, 'signed_in');
    assert.equal(snap.result.websiteRenew?.state, 'renewed');
    assert.ok(codeBuf.every(b => b === 0), 'SMS code buffer zeroed after use');
    assert.deepEqual(calls, [
      'password',
      'challenge',
      ['send_sms', MOBILE, 'lot1', 'dev_648_test'],
      ['login_sms', MOBILE, '654321', 'dev_648_test', true],
      'renew_website',
    ]);
  } finally {
    await manager.shutdown();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});
