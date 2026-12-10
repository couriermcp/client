import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import {createActionManager} from '../src/auth/action-manager.mjs';
import {
  ensureJdAppProfile,
  ensureJdBusinessSession,
  jumpJdBusiness,
  loginJdApp,
  preflightJdApp,
  refreshJdApp,
} from '../src/auth/jd-app-auth.mjs';
import {CREDENTIAL_CSP, SLIDER_CSP, buildCaptchaCsp, startCredentialPortal} from '../src/auth/portal.mjs';
import {deviceIdForSf, renewSfWebsite, sendSfAppSms} from '../src/auth/sf-app-auth.mjs';
import {launchChromeGui, pageCall, readAcrossRedirect, waitProfileUnlocked} from '../src/browser/cdp.mjs';
import {JdPortal, portalLabelScript, portalSurfaceScript, portalVars} from '../src/carriers/jd-portal.mjs';
import {
  normalizeHkDistrict,
  normalizeJdPayMethod,
  sendFillScript,
  sendSessionScript,
  sendSubmitScript,
  webSendPlan,
} from '../src/carriers/jd-web.mjs';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {assertCleanWorkerEgress, stripForbiddenKeys} from '../src/core/egress-guard.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {applySetCookies, executeLocalHttpRequest, formatCookieHeader} from '../src/core/http-exec.mjs';
import {
  buildBusinessJumpUrl,
  extractResponseTlvs,
  sealLocalPacket,
  teaDecrypt,
  teaEncrypt,
} from '../src/core/packet-sealer.mjs';
import {MCP_TOOLS} from '../src/adapters/mcp/protocol.mjs';
import {createHalfPagePrinter, packingSpec, runRenderer} from '../src/print/pipeline.mjs';
import {hasPython} from './print-fixtures.mjs';
import {testWebConfig} from './web-config-fixture.mjs';

const jsonResp = (data, init = {}) => new Response(JSON.stringify(data), {
  status: 200,
  ...init,
  headers: {'content-type': 'application/json', ...(init.headers || {})},
});

function mkTlv(tag, buf) {
  const h = Buffer.alloc(4);
  h.writeUInt16BE(tag, 0);
  h.writeUInt16BE(buf.length, 2);
  return Buffer.concat([h, buf]);
}

function buildBinaryResponse({command = 39, subcommand = 3, sequence = 1, replyCode = 0, tlvs = []}) {
  const hdr = Buffer.alloc(31);
  hdr.writeUInt32BE(sequence, 14);
  hdr.writeUInt16BE(command, 22);
  hdr.writeUInt16BE(subcommand, 24);
  hdr.writeInt8(replyCode, 30);
  const full = Buffer.concat([hdr, ...tlvs]);
  full.writeUInt16BE(full.length, 0);
  return full;
}

function httpCall(port, {method = 'GET', path, host = `127.0.0.1:${port}`, body = null, contentType = 'application/x-www-form-urlencoded'} = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {Host: host, ...(body != null ? {'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body)} : {})},
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// --- A. Packet Sealer, Cookies, Egress Guard, Binary Decode, Session Canaries ---

test('packet-sealer: offset 31 TLV parsing, expect check, trailing 7-zero TEA verification, TLV 17 wjmpkey', () => {
  const key = Buffer.from('0123456789abcdef', 'utf8');
  const tokenBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
  const jumpUrl = 'https://jump.example.test/handoff';
  const raw = buildBinaryResponse({
    command: 2,
    subcommand: 9,
    sequence: 7,
    replyCode: 0,
    tlvs: [
      mkTlv(17, tokenBytes),
      mkTlv(23, Buffer.from(jumpUrl, 'utf8')),
      mkTlv(49, Buffer.from('SID_TEST_99', 'utf8')),
    ],
  });
  const enc = teaEncrypt(raw, key);
  const dec = teaDecrypt(enc, key);
  const {localSecrets, nonSecret} = extractResponseTlvs(dec, {command: 2, subcommand: 9, sequence: 7});
  assert.equal(nonSecret.status, 0);
  assert.equal(nonSecret.replyCode, 0);
  assert.equal(nonSecret.sid, 'SID_TEST_99');
  assert.equal(nonSecret.hasJumpToken, true);
  assert.deepEqual(localSecrets.jumpToken, tokenBytes);
  assert.equal(localSecrets.jumpUrl, jumpUrl);

  // Expect mismatch throws
  assert.throws(() => extractResponseTlvs(dec, {command: 2, subcommand: 9, sequence: 8}), /mismatched_binary_sequence/);
  // Corrupted length throws
  const badLen = Buffer.from(dec);
  badLen.writeUInt16BE(badLen.length + 1, 0);
  assert.throws(() => extractResponseTlvs(badLen), /invalid_binary_frame_length/);

  // Corrupted trailing 7-zero padding in TEA ciphertext throws
  const tampered = Buffer.from(enc);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => teaDecrypt(tampered, key), /invalid_tea_padding/);

  // Local wjmpkey + toUrl construction from declarative handoffSpec
  const handoffSpec = {
    appId: 2324,
    maxBytes: 256,
    destination: 'https://biz.example.test/pages/index',
    allowedDomains: ['example.test'],
    queryParam: 'wjmpkey',
    targetParam: 'to',
  };
  const built = buildBusinessJumpUrl({jumpUrl, jumpToken: tokenBytes, pin: 'jd_pin_1', handoffSpec});
  const parsedTo = new URL(built.toUrl);
  assert.equal(parsedTo.origin, 'https://jump.example.test');
  assert.equal(parsedTo.searchParams.get('to'), handoffSpec.destination);
  const decodedKey = Buffer.from(parsedTo.searchParams.get('wjmpkey'), 'base64url');
  const pinLen = decodedKey.readUInt16BE(0);
  assert.equal(decodedKey.subarray(2, 2 + pinLen).toString('utf8'), 'jd_pin_1');
  assert.equal(decodedKey.readUInt16BE(2 + pinLen), 2324);
  assert.equal(decodedKey.readUInt16BE(4 + pinLen), tokenBytes.length);
  assert.deepEqual(decodedKey.subarray(6 + pinLen), tokenBytes);

  // Foreign domain or oversized payload refused
  assert.throws(() => buildBusinessJumpUrl({jumpUrl: 'https://evil.invalid/x', jumpToken: tokenBytes, pin: 'p', handoffSpec}), /unexpected_handoff/);
  assert.throws(() => buildBusinessJumpUrl({jumpUrl, jumpToken: tokenBytes, pin: 'p'.repeat(300), handoffSpec}), /handoff_exceeds_max_bytes/);
});

test('http-exec: RFC domain/path/secure cookies, binary_base64, ephemeral HTMSESSION, fallbackUrls retry on empty obj', async () => {
  const now = Date.now();
  let jar = applySetCookies([], [
    'sid=HOST_ONLY; Path=/api; Secure',
    'shared=SUB_OK; Domain=.carrier.test; Path=/; Max-Age=3600',
    'foreign=REJECTED; Domain=evil.test; Path=/',
  ], 'https://a.carrier.test/api/v1', {now});

  assert.equal(formatCookieHeader(jar, 'https://a.carrier.test/api/v1', now), 'sid=HOST_ONLY; shared=SUB_OK');
  assert.equal(formatCookieHeader(jar, 'http://a.carrier.test/api/v1', now), 'shared=SUB_OK', 'Secure cookie omitted on http');
  assert.equal(formatCookieHeader(jar, 'https://b.carrier.test/api/v1', now), 'shared=SUB_OK', 'hostOnly cookie omitted on sibling host');
  assert.equal(formatCookieHeader(jar, 'https://a.carrier.test/other', now), 'shared=SUB_OK', 'path-scoped cookie omitted outside /api');
  assert.equal(jar.some(c => c.name === 'foreign'), false, 'cross-domain Set-Cookie ignored');

  // binary_base64 + HTMSESSION stays ephemeral without polluting existing sf.website jar
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-http-'));
  try {
    const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
    await engine.sessions.saveCookieJar('sf.website', [{name: 'loginUser', value: '56881672', expires: now + 86400000}]);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const qrRes = await executeLocalHttpRequest({
      url: 'https://htm.carrier.test/getqrcode',
      authChannel: 'sf.none',
      responseDecode: {mode: 'binary_base64'},
    }, {
      sessionStore: engine.sessions,
      fetchImpl: async () => new Response(pngBytes, {status: 200, headers: {'set-cookie': 'HTMSESSION=EPHEMERAL_QR_TOKEN_1234; Path=/'}}),
    });
    assert.equal(qrRes.bodyBase64, pngBytes.toString('base64'));
    assert.equal(engine.sessions.getEphemeral('sf.htmsession'), 'EPHEMERAL_QR_TOKEN_1234');
    const persistedJar = await engine.sessions.getCookieJar('sf.website');
    assert.equal(persistedJar.some(c => c.name === 'HTMSESSION'), false, 'HTMSESSION must not pollute sf.website jar');

    // fallbackUrls retries on {success: false} / empty obj when retryOnEmptyObj is true
    const tried = [];
    const retryRes = await executeLocalHttpRequest({
      url: 'https://m1.carrier.test/print',
      fallbackUrls: ['https://m2.carrier.test/print', 'https://m3.carrier.test/print'],
      authChannel: 'public.als',
      retryOnEmptyObj: true,
    }, {
      sessionStore: engine.sessions,
      fetchImpl: async url => {
        tried.push(url);
        if (url.includes('m1')) return jsonResp({success: false, obj: null});
        if (url.includes('m2')) return jsonResp({success: true, obj: []});
        return jsonResp({success: true, obj: [{page: 1}], userPin: 'PIN_12345678', memberId: 'MEM_99999999'});
      },
    });
    assert.deepEqual(tried, ['https://m1.carrier.test/print', 'https://m2.carrier.test/print', 'https://m3.carrier.test/print']);
    assert.deepEqual(retryRes.bodyJson, {success: true, obj: [{page: 1}]});
    assert.equal('userPin' in retryRes.bodyJson, false);
    assert.equal('memberId' in retryRes.bodyJson, false);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('egress & session-store: strips carrier PIN/member fields, excludes bare phone numbers as raw canaries, uses Math.min expiry', async () => {
  assert.deepEqual(
    stripForbiddenKeys({waybillNo: 'JD1', userPin: 'u1', createPin: 'c1', operatorPin: 'o1', memberId: 'm1', memNo: 'n1'}),
    {waybillNo: 'JD1'},
  );
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-sess-'));
  try {
    const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
    const t1 = Date.now() + 2 * 86400000;
    const t2 = Date.now() + 6 * 86400000;
    await engine.sessions.saveCookieJar('sf.website', [
      {name: 'loginUser', value: '56881672', expires: t2},
      {name: 'remember-me', value: 'HIGH_ENTROPY_REMEMBER_TOKEN', expires: t1},
    ]);
    const canaries = await engine.sessions.collectSessionCanaries();
    assert.equal(canaries.includes('56881672'), false, 'bare 8-digit phone must not become raw substring canary');
    assert.equal(canaries.includes('HIGH_ENTROPY_REMEMBER_TOKEN'), true);
    // Legitimate phone in shipment passes egress; cookie assignment still blocked!
    assert.equal(assertCleanWorkerEgress({body: {sender: {phone: '56881672'}}, sessionCanaries: canaries}), true);
    assert.throws(() => assertCleanWorkerEgress({body: {raw: 'loginUser=56881672'}, sessionCanaries: canaries}), {code: 'credential_egress_blocked'});
    assert.throws(() => assertCleanWorkerEgress({body: {leak: 'HIGH_ENTROPY_REMEMBER_TOKEN'}, sessionCanaries: canaries}), {code: 'credential_egress_blocked'});

    const ch = await engine.sessions.assessChannels();
    assert.equal(ch['sf.website'].session_expires_at, new Date(t1).toISOString(), 'uses earliest expiry (Math.min)');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

// --- B. Full JD App Auth + SF App Auth Parity ---

test('jd-app-auth: bootstrap -> preflight (challenge) -> login -> jump -> refresh (pin preserved, transport error preserved)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-jdapp-'));
  const stagesSeen = [];
  let refreshMode = 'ok';
  const handoffSpec = {
    appId: 2324,
    maxBytes: 256,
    destination: 'https://biz.jd.test/pages/business/index',
    allowedDomains: ['jd.test'],
    queryParam: 'wjmpkey',
    targetParam: 'to',
    userAgent: 'TestMobileUA/1.0',
  };
  const jcapSpec = {
    scriptUrl: 'https://jcap.jd.test/home/app.js',
    proxyHost: 'jcap.jd.test',
    proxyPathPrefix: '/cgi-bin/',
    referer: 'https://h5.jd.test/app.html',
    origin: 'https://h5.jd.test',
    countryCode: '852',
    appId: '2324',
  };

  const engine = new CourierEngine({
    dataDir: dir,
    config: {...createDefaultConfig(), apiUrl: 'http://worker.local', apiKey: 'cmcp_live_1'},
    workerFetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body || '{}');
      if (path === '/v1/jd/auth/bootstrap') {
        return jsonResp({
          ok: true,
          state: 'jd_app_bootstrap',
          profileDefaults: {osVersion: '13', appVersion: '1.2.3'},
          guidVersionHex: '000100010000000d0020',
          guidHex: 'A'.repeat(32),
          jcap: jcapSpec,
          handoffSpec,
        });
      }
      if (path === '/v1/jd/auth/prepare') {
        stagesSeen.push(body.stage);
        const prefix = Buffer.alloc(31);
        const cmdMap = {preflight: [39, 2], login: [39, 3], jump: [2, 9], refresh: [3, 2]};
        const [command, subcommand] = cmdMap[body.stage];
        const slots = body.stage === 'login'
          ? [{kind: 'username_md5_password_tlv', tag: 2}, ...(body.challenge ? [{kind: 'verify_token_tlv', tag: 17}] : [])]
          : body.stage === 'jump' || body.stage === 'refresh'
            ? [{kind: 'session_a2_tlv', tag: 10}, {kind: 'session_pin_tlv', tag: 16}]
            : [];
        return jsonResp({
          ok: true,
          action: 'packet_seal',
          stage: body.stage,
          expect: {command, subcommand, sequence: body.sequence},
          ...(body.stage === 'jump' ? {handoffSpec} : {}),
          seal: {
            targetUrl: `https://wlogin.jd.test/${body.stage}?seq=${body.sequence}`,
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            prefixBase64: prefix.toString('base64'),
            suffixBase64: '',
            localSlots: slots,
          },
        });
      }
      if (path === '/v1/jd/auth/parse') {
        if (body.stage === 'preflight' && body.status !== 0) {
          return jsonResp({ok: true, result: {state: 'challenge_required', sid: body.sid, jcap: jcapSpec}});
        }
        return jsonResp({ok: true, result: {state: body.status === 0 ? 'ok' : 'rejected'}});
      }
      return jsonResp({ok: false}, {status: 404});
    },
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      if (u.hostname === 'wlogin.jd.test') {
        const stage = u.pathname.slice(1);
        const seq = Number(u.searchParams.get('seq'));
        const raw = Buffer.from(init.body, 'base64');
        const key = raw.subarray(0, 16);
        if (stage === 'preflight') {
          const resp = buildBinaryResponse({command: 39, subcommand: 2, sequence: seq, replyCode: 16, tlvs: [mkTlv(49, Buffer.from('SID_CHALLENGE_1'))]});
          return new Response(teaEncrypt(resp, key).toString('base64'), {status: 200});
        }
        if (stage === 'login') {
          const ttl = Buffer.alloc(8);
          ttl.writeUInt32BE(3600, 0);
          ttl.writeUInt32BE(7200, 4);
          const resp = buildBinaryResponse({
            command: 39,
            subcommand: 3,
            sequence: seq,
            replyCode: 0,
            tlvs: [mkTlv(10, Buffer.from('A2_INITIAL_TOKEN')), mkTlv(16, Buffer.from('JD_PIN_OWNER')), mkTlv(14, ttl)],
          });
          return new Response(teaEncrypt(resp, key).toString('base64'), {status: 200});
        }
        if (stage === 'jump') {
          const resp = buildBinaryResponse({
            command: 2,
            subcommand: 9,
            sequence: seq,
            replyCode: 0,
            tlvs: [mkTlv(17, Buffer.from('JUMP_RAW_TOKEN')), mkTlv(23, Buffer.from('https://jump.jd.test/to'))],
          });
          return new Response(teaEncrypt(resp, key).toString('base64'), {status: 200});
        }
        if (stage === 'refresh') {
          if (refreshMode === 'transport_error') throw new Error('ECONNRESET');
          const ttl = Buffer.alloc(8);
          ttl.writeUInt32BE(3600, 0);
          ttl.writeUInt32BE(7200, 4);
          // Notice: JD omits TLV 16 on refresh!
          const resp = refreshMode === 'reject'
            ? buildBinaryResponse({command: 3, subcommand: 2, sequence: seq, replyCode: 5, tlvs: []})
            : buildBinaryResponse({command: 3, subcommand: 2, sequence: seq, replyCode: 0, tlvs: [mkTlv(10, Buffer.from('A2_REFRESHED_TOKEN')), mkTlv(14, ttl)]});
          return new Response(teaEncrypt(resp, key).toString('base64'), {status: 200});
        }
      }
      if (u.hostname === 'jump.jd.test') {
        assert.equal(init.headers['User-Agent'], 'TestMobileUA/1.0');
        assert.ok(u.searchParams.get('wjmpkey'));
        return new Response('', {
          status: 302,
          headers: {
            location: 'https://biz.jd.test/pages/business/index',
            'set-cookie': 'pt_key=BIZ_COOKIE_SECRET_1; Domain=.jd.test; Path=/; Secure',
          },
        });
      }
      if (u.hostname === 'biz.jd.test') {
        assert.match(init.headers.Cookie || '', /pt_key=BIZ_COOKIE_SECRET_1/);
        return new Response('<html>ok</html>', {status: 200});
      }
      return new Response('not found', {status: 404});
    },
  });

  try {
    const prof = await ensureJdAppProfile(engine);
    assert.ok(prof.profile.uuid);
    assert.equal(prof.profile.guidHex, 'A'.repeat(32));

    const pre = await preflightJdApp({engine, username: 'jd_merchant'});
    assert.equal(pre.state, 'challenge_required');
    assert.equal(pre.sid, 'SID_CHALLENGE_1');
    assert.equal(pre.jcap.proxyHost, 'jcap.jd.test');

    const logged = await loginJdApp({
      engine,
      username: 'jd_merchant',
      passwordBuf: Buffer.from('pw123456'),
      challenge: {sid: pre.sid, verifyToken: 'VT_SOLVED_1'},
    });
    assert.equal(logged.state, 'signed_in');

    const jumped = await jumpJdBusiness({engine});
    assert.equal(jumped.state, 'ready');
    assert.equal((await engine.sessions.getCookieJar('jd.business')).length, 1);

    // Refresh preserves pin & profile when TLV 16 is omitted
    const refreshed = await refreshJdApp({engine, force: true});
    assert.equal(refreshed.state, 'renewed');
    const savedAfterRefresh = await engine.sessions.getSession('jd.app');
    assert.equal(savedAfterRefresh.pin, 'JD_PIN_OWNER');
    assert.equal(savedAfterRefresh.profile.uuid, prof.profile.uuid);
    assert.equal(savedAfterRefresh.a2, Buffer.from('A2_REFRESHED_TOKEN').toString('base64url'));

    // Transport error retains saved session -> session_unverified
    refreshMode = 'transport_error';
    const unverified = await refreshJdApp({engine, force: true});
    assert.equal(unverified.state, 'session_unverified');
    assert.ok((await engine.sessions.getSession('jd.app')).a2, 'saved token kept on transport error');

    // Explicit carrier rejection clears token -> login_required (keeps profile)
    refreshMode = 'reject';
    const rejected = await refreshJdApp({engine, force: true});
    assert.equal(rejected.state, 'login_required');
    const cleared = await engine.sessions.getSession('jd.app');
    assert.equal(cleared.a2, null);
    assert.equal(cleared.profile.uuid, prof.profile.uuid);

    // ensureJdBusinessSession throws jd_app_login_required when cleared
    await assert.rejects(() => ensureJdBusinessSession({engine}), {code: 'jd_app_login_required'});
    assert.deepEqual(stagesSeen, ['preflight', 'login', 'jump', 'refresh', 'refresh', 'refresh']);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('sf-app-auth: deviceId persisted before login, 001 clears memberId, sendSfAppSms distinguishes rejection vs uncertainty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-sfapp-'));
  let smsMode = 'reject';
  const engine = new CourierEngine({
    dataDir: dir,
    config: {...createDefaultConfig(), apiUrl: 'http://worker.local', apiKey: 'cmcp_live_1'},
    workerFetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body || '{}');
      if (path === '/v1/sf/app/auth/bootstrap') return jsonResp({ok: true, saltBody: 's', passwordKey: {key: '0123456789abcdef', iv: 'fedcba9876543210'}, jsbundle: 'j'.repeat(32), clientVersion: '3.14.0'});
      if (path === '/v1/sf/app/auth/sign') return jsonResp({ok: true, state: 'sf_app_signed', encryptMD5: 'a'.repeat(32), sytToken: 'a'.repeat(32), mediaCode: 'AndroidML'});
      if (path === '/v1/sf/app/request/prepare') {
        return jsonResp({
          ok: true,
          action: 'sf_app_request',
          stage: body.stage,
          request: {url: `https://app.sf-express.com/fake/${body.stage}`, bodyTemplate: {mobile: {$local: 'mobile'}}, headerTemplate: {}},
          success: {flag: 'success'},
          extract: {},
        });
      }
      if (path === '/v1/sf/auth/qr/prepare') {
        return jsonResp({ok: true, action: 'http_request', request: {id: body.stage, method: 'GET', url: 'https://htm.sf-express.com/getqrcode', authChannel: 'sf.none'}});
      }
      return jsonResp({ok: false}, {status: 404});
    },
    fetchImpl: async url => {
      if (url.endsWith('/sms_send')) {
        if (smsMode === 'reject') return jsonResp({success: false, errorCode: '999', errorMessage: 'Too many requests'});
        if (smsMode === 'network') throw new Error('ETIMEDOUT');
        return new Response('<html>502 Bad Gateway</html>', {status: 502});
      }
      if (url.endsWith('/getqrcode')) return jsonResp({ok: true}, {headers: {'set-cookie': 'HTMSESSION=ABCDEF0123456789ABCDEF0123456789; Path=/'}});
      if (url.endsWith('/qr_scan')) return jsonResp({success: false, errorCode: '001', errorMessage: 'Session expired'});
      return jsonResp({success: true});
    },
  });

  try {
    const devId = await deviceIdForSf(engine.sessions);
    assert.match(devId, /^[0-9a-f-]{36}$/);
    const persisted = await engine.sessions.getSession('sf.app');
    assert.equal(persisted.deviceId, devId, 'deviceId persisted immediately');
    assert.equal(await deviceIdForSf(engine.sessions), devId, 'reused on retry');

    const proof = {lot_number: 'l', captcha_output: 'o', pass_token: 'p', gen_time: '1'};
    await assert.rejects(() => sendSfAppSms({engine, mobile: '91234567', sliderProof: proof}), {code: 'sf_sms_rejected'});
    smsMode = 'network';
    assert.equal((await sendSfAppSms({engine, mobile: '91234567', sliderProof: proof})).state, 'sms_send_uncertain');
    smsMode = 'non_json';
    assert.equal((await sendSfAppSms({engine, mobile: '91234567', sliderProof: proof})).state, 'sms_send_uncertain');

    // Error code 001 during renewSfWebsite clears memberId (keeping deviceId & mobile) and throws sf_app_login_required
    await engine.sessions.saveSession('sf.app', {memberId: 'M1', memNo: 'N1', mobile: '91234567', deviceId: devId});
    await assert.rejects(() => renewSfWebsite({engine}), {code: 'sf_app_login_required'});
    const after001 = await engine.sessions.getSession('sf.app');
    assert.equal(after001.memberId, null);
    assert.equal(after001.deviceId, devId);
    assert.equal(after001.mobile, '91234567');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

// --- C. Chrome CDP, JD Portal & JD Web Fixes ---

test('cdp: readAcrossRedirect retries transient errors, launchChromeGui writes Default/Preferences, win32 lockfile check', async () => {
  let attempts = 0;
  const val = await readAcrossRedirect({
    async evaluate() {
      if (++attempts < 3) throw Object.assign(new Error('cdp_failed'), {code: 'cdp_failed'});
      return 'signed_out';
    },
  }, 'expr', 3, 5);
  assert.equal(val, 'signed_out');
  assert.equal(attempts, 3);

  const dir = await mkdtemp(join(tmpdir(), 'cmcp-gui-'));
  try {
    const profile = join(dir, 'prof');
    const spawned = [];
    launchChromeGui({
      profile,
      url: 'https://wl.jdl.com/login',
      allowedOrigins: ['https://wl.jdl.com'],
      binary: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      spawnImpl: (...a) => { spawned.push(a); return {unref() {}, on() {}}; },
    });
    assert.equal(spawned.length, 1);
    const prefs = JSON.parse(await readFile(join(profile, 'Default', 'Preferences'), 'utf8'));
    assert.equal(prefs.credentials_enable_service, false);
    assert.equal(prefs.profile.password_manager_enabled, false);
    assert.equal(prefs.profile.exit_type, 'Normal');
    assert.equal(prefs.session.restore_on_startup, 5);

    // win32 lockfile detection
    await writeFile(join(profile, 'lockfile'), '');
    assert.equal(await waitProfileUnlocked(profile, 10, {platform: 'win32', pollMs: 5}), false);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('jd-portal: configArgs passed as array [{}], case-insensitive loginQueryPattern, marks signed_out in session store', async () => {
  const cfg = testWebConfig();
  const seenConfigArgs = [];
  const apis = {
    loadSettings: async args => { seenConfigArgs.push(args); return {data: {code: 0, data: {settings: {printPreview: 1, printSize: '100*100'}}}}; },
    listRows: async () => ({data: {code: 0, data: {data: [{waybillCode: 'JDX000000000001', orderId: 'O-1'}]}}}),
    printRows: async () => ({data: {code: 0, data: {pdfUrl: 'https://storage.jdl.test/a.pdf'}}}),
  };
  const cache = {m1: {exports: {a: apis}}};
  const win = {
    chunkCache: {
      push([, mods, entries]) {
        const req = () => {};
        req.c = cache;
        mods[entries[0][0]]({}, {}, req);
      },
    },
  };
  win.chunkCache = Object.assign([], {push: win.chunkCache.push});
  const ctx = {
    window: win,
    document: {body: {innerText: '列印面單'}},
    location: new URL('https://logistics-center.jdl.com/searchExpress'),
    URL,
    setTimeout,
    btoa: v => Buffer.from(v, 'latin1').toString('base64'),
    fetch: async () => ({ok: true, status: 200, arrayBuffer: async () => Buffer.from('%PDF-1.4\n').buffer}),
  };
  const out = await vm.runInNewContext(pageCall(portalLabelScript, cfg.portal, portalVars(cfg, 'JDX000000000001', {mode: 'lookup'})), ctx);
  assert.equal(out.state, 'found');
  assert.deepEqual(JSON.parse(JSON.stringify(seenConfigArgs[0])), [{}], 'fill(cfg.configArgs) passes [{}]');

  // Case-insensitive loginQueryPattern & https://*.jdl.com verification in portalSurfaceScript
  const surfCtx = {document: {body: {innerText: '列印面單'}}, location: new URL('https://wl.jdl.com/?LOGINTYPE=PASSPORT'), setTimeout};
  assert.equal(await vm.runInNewContext(pageCall(portalSurfaceScript, cfg.portal), surfCtx), 'signed_out');
  const foreignCtx = {document: {body: {innerText: '列印面單'}}, location: new URL('https://evil.example/'), setTimeout};
  assert.equal(await vm.runInNewContext(pageCall(portalSurfaceScript, cfg.portal), foreignCtx), 'signed_out');

  // JdPortal marks jd.portal signed_out when portal_login_required is returned
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-jdp-'));
  try {
    const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
    await engine.sessions.markBrowserChannel('jd.portal', 'signed_in');
    const portal = new JdPortal({
      dataDir: dir,
      engine,
      loadConfig: async () => cfg,
      session: async (_opts, fn) => fn({navigate: async () => {}, evaluate: async () => ({state: 'portal_login_required'})}),
    });
    await assert.rejects(() => portal.fetchLabel({waybillNo: 'JDX000000000001'}), {code: 'portal_login_required'});
    assert.equal((await engine.sessions.getSession('jd.portal')).state, 'signed_out');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('jd-web: district normalization, Chinese payMethod aliases, SingleHKMO priority, substring submit guard, statusMessage priority', async () => {
  assert.equal(normalizeHkDistrict('觀塘'), '觀塘區');
  assert.equal(normalizeHkDistrict('观塘区'), '觀塘區');
  assert.equal(normalizeHkDistrict('离岛'), '離島區');
  assert.equal(normalizeJdPayMethod('寄付月結'), 'monthly');
  assert.equal(normalizeJdPayMethod('現結'), 'cash');
  assert.equal(normalizeJdPayMethod('到付'), 'receiver');

  const cfg = testWebConfig();
  const plan = webSendPlan({
    carrier: 'jd',
    payMethod: '現結',
    weightKg: 1,
    cargoName: '咖啡',
    sender: {name: 'A', phone: '91234567', address: '觀塘道', district: '观塘'},
    recipient: {name: 'B', phone: '61234567', address: '沙田', district: '沙田'},
  }, cfg);
  assert.equal(plan.sender.district, '觀塘區');
  assert.equal(plan.receiver.district, '沙田區');

  // sendSessionScript prefers SingleHKMO over outer component with orderType
  const rootVm = {
    $options: {name: 'Outer'},
    $data: {orderType: '1', isHant: false},
    $children: [{$options: {name: 'SingleHKMO'}, $data: {orderType: '2', isHant: true}, $children: []}],
  };
  const sessCtx = {
    document: {querySelector: sel => (sel === '#__nuxt' ? {__vue__: rootVm} : null)},
    location: {href: 'https://www.jdl.com/zh-HK/send/'},
    setTimeout: fn => setImmediate(fn),
  };
  const seen = await vm.runInNewContext(pageCall(sendSessionScript, cfg.send), sessCtx);
  assert.equal(seen.orderType, '2');
  assert.equal(seen.hant, true);

  // Substring submit guard blocks button containing blockedSubmitText
  let clicks = 0;
  class HTMLElement { click() { clicks++; } }
  const win = {};
  await vm.runInNewContext(pageCall(sendFillScript, cfg.send, plan), {
    window: win, HTMLElement, location: {href: 'https://www.jdl.com/'}, Date,
    document: {querySelectorAll: () => [], querySelector: () => null, body: {innerText: ''}},
    setTimeout: fn => setImmediate(fn),
  });
  Object.assign(new HTMLElement(), {innerText: '確認並提交訂單 HK$36'}).click();
  assert.equal(win.__blockedSubmit, 1);
  assert.equal(clicks, 0);

  // sendSubmitScript preserves statusMessage priority over message
  const btn = {innerText: '提交訂單', classList: {contains: () => false}, click() {
    submitCtx.window.$nuxt.$api.proxy.createOrder();
  }};
  const submitCtx = {
    window: {
      $nuxt: {
        $api: {
          proxy: {
            createOrder: async () => ({statusCode: 5, statusMessage: '詳細錯誤原因', message: '通用錯誤'}),
          },
        },
      },
    },
    document: {
      querySelectorAll: () => [btn],
      querySelector: () => null,
      body: {innerText: ''},
    },
    location: {href: 'https://www.jdl.com/send'},
    setTimeout: fn => setImmediate(fn),
  };
  const subRes = await vm.runInNewContext(
    pageCall(sendSubmitScript, {...cfg.send, waybillExact: cfg.waybillPattern}, {pattern: cfg.pageWaybillPattern}),
    submitCtx,
  );
  assert.equal(subRes.message, '詳細錯誤原因');
});

// --- D. Engine, Print Pipeline, MCP Schema ---

test('engine: draft defaults + blocked prepare state, commit book_rejected, JD track fallback, SF cancel pickupType & cancelled print refusal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-eng-'));
  const workerCalls = [];
  let prepareMode = 'blocked';
  let commitMode = 'rejected';
  const engine = new CourierEngine({
    dataDir: dir,
    config: {
      ...createDefaultConfig(),
      apiUrl: 'http://worker.local',
      apiKey: 'cmcp_live_1',
      sender: {name: '阿May', phone: '91234567', address: '觀塘道1號', district: '觀塘區'},
      sf: {monthlyAccount: '8520001234', defaultPayWay: 'monthly'},
    },
    workerFetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body || '{}');
      workerCalls.push({path, body});
      if (path === '/v1/sf/door/prepare') {
        if (prepareMode === 'blocked') return jsonResp({ok: true, action: 'done', result: {state: 'needs_web_address', reason: 'missing_district'}});
        return jsonResp({ok: true, action: 'done', result: {quote: {amountHkd: 32}}, commitToken: 'ct1'});
      }
      if (path === '/v1/sf/door/commit') {
        if (commitMode === 'rejected') return jsonResp({ok: true, action: 'done', result: {state: 'book_rejected', reason: 'credit_limit'}});
        return jsonResp({ok: true, action: 'done', result: {state: 'created', waybillNo: 'SF1688999001', appointmentNo: 'APPT99'}});
      }
      if (path === '/v1/sf/door/cancel') {
        return jsonResp({ok: true, action: 'done', result: {state: 'cancelled_verified', cancelled: true}});
      }
      if (path === '/v1/jd/app/track') {
        return jsonResp({ok: true, action: 'http_request', request: {url: 'https://jd.test/track', authChannel: 'jd.business'}});
      }
      return jsonResp({ok: false}, {status: 404});
    },
  });
  engine.jdWeb = {
    async track(code) { return {state: 'sent', found: true, channel: 'jd.web_send', waybillNo: code}; },
    async list(page) { return {state: 'ok', found: true, channel: 'jd.web_send', page, total: 1, rows: [{waybillNo: 'JDX000000000123'}]}; },
  };
  engine.jdPortal = {async lookup() { return {state: 'not_found'}; }};

  try {
    // Blocked prepare throws structured error instead of returning broken draftId
    await assert.rejects(() => engine.draftShipment({
      carrier: 'sf',
      sender: {name: '', phone: ''},
      recipient: {name: '陳', phone: '61234567', address: '旺角'},
    }), {code: 'needs_web_address'});
    const prepCall = workerCalls.find(c => c.path === '/v1/sf/door/prepare');
    assert.equal(prepCall.body.shipment.payMethod, 'monthly', 'applies config default payMethod');
    assert.equal(prepCall.body.shipment.sender.name, '阿May', 'blank sender fields do not clobber config.sender');

    // book_rejected is never labeled booked
    prepareMode = 'ok';
    const d1 = await engine.draftShipment({carrier: 'sf', reference: 'REF-REJ', recipient: {name: '陳', phone: '61234567', address: '旺角'}});
    const c1 = await engine.commitShipment({draftId: d1.draftId});
    assert.equal(c1.result.state, 'book_rejected');
    assert.equal((await engine.safety.getJob('sf', 'REF-REJ')).state, 'book_rejected');

    // Created -> cancel passes pickupType '1' & marks local job cancelled -> printer refuses cancelled waybill
    commitMode = 'created';
    const d2 = await engine.draftShipment({carrier: 'sf', reference: 'REF-OK', recipient: {name: '陳', phone: '61234567', address: '旺角'}});
    await engine.commitShipment({draftId: d2.draftId});
    const cp = await engine.previewCancel({carrier: 'sf', waybillNo: 'SF1688999001'});
    assert.equal(cp.appointmentNo, 'APPT99', 'auto-filled from local job');
    await engine.commitCancel({cancelPreviewId: cp.cancelPreviewId});
    const cancelCall = workerCalls.find(c => c.path === '/v1/sf/door/cancel');
    assert.equal(cancelCall.body.pickupType, '1');
    assert.equal((await engine.safety.getJob('sf', 'REF-OK')).state, 'cancelled');

    const printer = createHalfPagePrinter({dataDir: dir, engine, wsl: false});
    await assert.rejects(() => printer.labelPreview({carrier: 'sf', waybillNo: 'SF1688999001'}), {code: 'waybill_cancelled'});

    // packingSpec supports recipient.mobile fallback
    const spec = packingSpec({waybillNo: 'SF1688999001', recipient: {name: '陳大文', mobile: '98887777'}});
    assert.match(spec.recipientLines[0], /98887777/);

    // JD track falls through when jd.app is unauthenticated; list falls back to jd.web_send
    const tracked = await engine.trackShipment({carrier: 'jd', waybillNo: 'JDX000000000123'});
    assert.equal(tracked.result.found, true);
    assert.equal(tracked.result.channel, 'jd.web_send');
    const listed = await engine.trackShipment({carrier: 'jd', lookupKind: 'list', page: 2});
    assert.equal(listed.result.channel, 'jd.web_send');
    assert.equal(listed.result.page, 2);

    // MCP schema has new draft & track properties
    const draftTool = MCP_TOOLS.find(t => t.name === 'couriermcp_shipment_draft');
    for (const k of ['volumeM3', 'volumeCm3', 'quantity', 'bookChannel', 'pickupStart', 'remark', 'pickupRemark', 'expressFallbackApproved']) {
      assert.ok(k in draftTool.inputSchema.properties, `draft schema missing ${k}`);
    }
    const trackTool = MCP_TOOLS.find(t => t.name === 'couriermcp_shipment_track');
    assert.ok('page' in trackTool.inputSchema.properties, 'track schema missing page');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('render-half-page.py: allows port 4431 in remote image allowlist', async t => {
  if (!(await hasPython([]))) return t.skip('python3 not installed');
  const res = await runRenderer(['--check-image-url', 'https://img.sf-express.com:4431/logo.png']);
  assert.equal(res.allowed, true);
  await assert.rejects(() => runRenderer(['--check-image-url', 'https://img.sf-express.com:8443/logo.png']), {code: 'label_image_host_denied'});
});

// --- E. Redesigned Local Login Portal + Action Manager Direct SMS & JD JCap Flows ---

test('portal UI & security: trailing-slash 302, same-origin referrer, polished screens, JCap proxy & CSPs', async () => {
  const proxied = [];
  const portal = await startCredentialPortal({
    title: 'CourierMCP — SF Express HK Sign-In',
    carrier: 'sf',
    fetchImpl: async (url, init) => {
      proxied.push({url, headers: init.headers, method: init.method});
      return jsonResp({code: 0, ok: true});
    },
  });
  try {
    const barePrefix = portal.pathPrefix.slice(0, -1);
    const redir = await httpCall(portal.port, {path: barePrefix});
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.location, portal.pathPrefix);
    assert.equal(redir.headers['referrer-policy'], 'same-origin');

    // Credentials stage with direct SMS button & strict script-src 'none'
    const credStage = portal.setStage('credentials', {allowSmsFallback: true});
    const credPage = await httpCall(portal.port, {path: portal.pathPrefix});
    assert.equal(credPage.headers['content-security-policy'], CREDENTIAL_CSP);
    assert.doesNotMatch(credPage.text, /<script/i);
    assert.match(credPage.text, /SF Express HK/);
    assert.match(credPage.text, /本機零憑證/);
    assert.match(credPage.text, /name="mode" value="sms"/);
    const csrf = /name="csrf" value="([0-9a-f]{64})"/.exec(credPage.text)[1];
    const smsSubmit = await httpCall(portal.port, {
      method: 'POST',
      path: `${portal.pathPrefix}submit/credentials`,
      body: `csrf=${csrf}&account=91234567&secret=&mode=sms`,
    });
    assert.equal(smsSubmit.status, 303);
    assert.deepEqual((await credStage.promise).mode, 'sms');

    // Status loading screen has pure CSS spinner & no scripts
    const statusPage = await httpCall(portal.port, {path: `${portal.pathPrefix}status`});
    assert.equal(statusPage.headers['content-security-policy'], CREDENTIAL_CSP);
    assert.doesNotMatch(statusPage.text, /<script/i);
    assert.match(statusPage.text, /spinner/);

    // Slider stage sets SLIDER_CSP with frame-src https://*.geetest.com
    portal.setStage('slider', {captcha: {captchaId: 'cid123', language: 'zho-hk'}});
    const sliderPage = await httpCall(portal.port, {path: portal.pathPrefix});
    assert.equal(sliderPage.headers['content-security-policy'], SLIDER_CSP);
    assert.match(SLIDER_CSP, /frame-src https:\/\/\*\.geetest\.com/);

    // QR stage renders data URL PNG with script-src 'none'
    portal.setStage('qr', {qrDataUrl: 'data:image/png;base64,iVBORw0KGgo='});
    const qrPage = await httpCall(portal.port, {path: portal.pathPrefix});
    assert.equal(qrPage.headers['content-security-policy'], CREDENTIAL_CSP);
    assert.doesNotMatch(qrPage.text, /<script/i);
    assert.match(qrPage.text, /data:image\/png;base64,iVBORw0KGgo=/);

    // Captcha stage (JD JCap) + local /jcap/cgi-bin/* proxy
    const jcap = {
      scriptUrl: 'https://jcap.jd.test/home/app.js',
      proxyHost: 'jcap.jd.test',
      proxyPathPrefix: '/cgi-bin/',
      referer: 'https://h5.jd.test/app.html',
      origin: 'https://h5.jd.test',
      countryCode: '852',
    };
    const capStage = portal.setStage('captcha', {captcha: {sid: 'S1', account: 'u1', uuid: 'U1', jcap}});
    const capPage = await httpCall(portal.port, {path: portal.pathPrefix});
    assert.equal(capPage.headers['content-security-policy'], buildCaptchaCsp(jcap));
    assert.match(capPage.text, /window\.device/);
    assert.match(capPage.text, /jcap\.jd\.test/);

    const okProxy = await httpCall(portal.port, {
      method: 'POST',
      path: `${portal.pathPrefix}jcap/cgi-bin/api/check`,
      body: 'a=1',
    });
    assert.equal(okProxy.status, 200);
    assert.equal(proxied[0].url, 'https://jcap.jd.test/cgi-bin/api/check');
    assert.equal(proxied[0].headers.Referer, 'https://h5.jd.test/app.html');
    assert.equal(proxied[0].headers.Origin, 'https://h5.jd.test');

    // Path outside proxyPathPrefix is blocked with 403
    const badProxy = await httpCall(portal.port, {path: `${portal.pathPrefix}jcap/admin/secret`});
    assert.equal(badProxy.status, 403);

    const capCsrf = /name="csrf" value="([0-9a-f]{64})"/.exec(capPage.text)[1];
    await httpCall(portal.port, {method: 'POST', path: `${portal.pathPrefix}submit/captcha`, body: `csrf=${capCsrf}&vt=VT_SECRET_999`});
    assert.equal((await capStage.promise).vtBuf.toString('utf8'), 'VT_SECRET_999');

    // Completed terminal screen renders cleanly
    portal.setTerminal('completed', 'All signed in locally.');
    const donePage = await httpCall(portal.port, {path: portal.pathPrefix});
    assert.equal(donePage.headers['content-security-policy'], CREDENTIAL_CSP);
    assert.match(donePage.text, /All signed in locally/);
  } finally {
    await portal.close();
  }
});

test('action-manager: direct SF SMS login + sms_send_uncertain notice, and live verifyBrowser before session_already_valid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-act-'));
  const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
  const stages = [];
  let current = null;
  const fakeStartPortal = async () => ({
    port: 5555,
    desktopUrl: 'http://127.0.0.1:5555/a/t/',
    pathPrefix: '/a/t/',
    allowHost() {},
    setStage(name, opts = {}) {
      stages.push({name, opts});
      let resolve;
      const promise = new Promise(res => { resolve = res; });
      current = {name, resolve};
      return {promise};
    },
    setTerminal() {},
    async close() {},
  });

  const manager = createActionManager({
    engine,
    startPortal: fakeStartPortal,
    sfLogin: async () => { throw new Error('password_should_not_be_called_in_sms_mode'); },
    sfSmsChallenge: async () => ({captchaId: 'cid', language: 'zho-hk'}),
    sfSendSms: async () => ({state: 'sms_send_uncertain', deviceId: 'dev_sms_1'}),
    sfLoginSms: async ({mobile, smsCode, deviceId}) => {
      assert.equal(mobile, '91234567');
      assert.equal(smsCode.toString(), '123456');
      assert.equal(deviceId, 'dev_sms_1');
      await engine.sessions.saveSession('sf.app', {memberId: 'M-SMS', mobile, deviceId});
      return {state: 'signed_in', channel: 'sf.app'};
    },
    sfRenew: async () => ({state: 'renewed', channel: 'sf.website'}),
    loadWebConfig: async () => ({
      portal: {portalUrl: 'https://wl.jdl.com/old', portalLoginUrl: 'https://wl.jdl.com/login-fresh'},
      send: {url: 'https://wl.jdl.com/send'},
      allowedOrigins: ['https://wl.jdl.com'],
    }),
    launchGui: opts => { stages.push({name: 'gui', url: opts.url}); },
    waitUnlocked: async () => true,
    verifyBrowser: async () => ({state: 'signed_out'}),
    pollMs: 5,
  });

  try {
    const act = await manager.startLogin({channel: 'sf.app'});
    current.resolve({account: '91234567', secretBuf: Buffer.alloc(0), mode: 'sms'});
    let snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    while (snap.stage !== 'slider') snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    current.resolve({lot_number: 'l', captcha_output: 'o', pass_token: 'p', gen_time: '1'});
    while (snap.stage !== 'sms') snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    const smsStage = stages.find(s => s.name === 'sms');
    assert.ok(smsStage.opts.warning, 'sms_send_uncertain shows warning instead of failing');
    current.resolve({codeBuf: Buffer.from('123456')});
    while (snap.status !== 'completed') snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    assert.equal(snap.result.state, 'signed_in');

    // Stale jd.portal marker is verified live via verifyBrowser -> cleared -> opens portalLoginUrl
    await import('node:fs/promises').then(fs => fs.mkdir(engine.sessions.paths.chromePortalProfile, {recursive: true}));
    await engine.sessions.markBrowserChannel('jd.portal', 'signed_in');
    const portalAct = await manager.startLogin({channel: 'jd.portal'});
    assert.ok(portalAct.actionId);
    let pSnap = await manager.poll({actionId: portalAct.actionId, waitSec: 1});
    while (!pSnap.windowOpened) pSnap = await manager.poll({actionId: portalAct.actionId, waitSec: 1});
    assert.equal(stages.find(s => s.name === 'gui').url, 'https://wl.jdl.com/login-fresh');
    await manager.cancel({actionId: portalAct.actionId});
  } finally {
    await manager.shutdown();
    await rm(dir, {recursive: true, force: true});
  }
});

test('action-manager: jd.app full flow (credentials -> preflight -> captcha -> login -> jumpJdBusiness) zeroes secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-jdact-'));
  const events = [];
  const engine = new CourierEngine({
    dataDir: dir,
    config: {...createDefaultConfig(), apiUrl: 'http://worker.local', apiKey: 'cmcp_live_1'},
    workerFetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body || '{}');
      if (path === '/v1/jd/auth/bootstrap') {
        return jsonResp({
          ok: true,
          profileDefaults: {osVersion: '13'},
          guidVersionHex: '000100010000000d0020',
          guidHex: 'B'.repeat(32),
          jcap: {scriptUrl: 'https://jcap.jd.test/app.js', proxyHost: 'jcap.jd.test', proxyPathPrefix: '/cgi-bin/'},
          handoffSpec: {appId: 2324, maxBytes: 256, destination: 'https://biz.jd.test/', allowedDomains: ['jd.test'], queryParam: 'wjmpkey', targetParam: 'to'},
        });
      }
      if (path === '/v1/jd/auth/prepare') {
        events.push(`prepare:${body.stage}`);
        const prefix = Buffer.alloc(31);
        const cmd = body.stage === 'login' ? [39, 3] : [39, 2];
        return jsonResp({
          ok: true,
          action: 'packet_seal',
          stage: body.stage,
          expect: {command: cmd[0], subcommand: cmd[1], sequence: body.sequence},
          seal: {
            targetUrl: `https://wlogin.jd.test/${body.stage}?seq=${body.sequence}`,
            prefixBase64: prefix.toString('base64'),
            suffixBase64: '',
            localSlots: body.stage === 'login' ? [{kind: 'username_md5_password_tlv', tag: 2}, {kind: 'verify_token_tlv', tag: 17}] : [],
          },
        });
      }
      if (path === '/v1/jd/auth/parse') {
        return jsonResp({ok: true, result: {state: 'ok'}});
      }
      return jsonResp({ok: false}, {status: 404});
    },
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      const seq = Number(u.searchParams.get('seq'));
      const raw = Buffer.from(init.body, 'base64');
      const key = raw.subarray(0, 16);
      const ttl = Buffer.alloc(8);
      ttl.writeUInt32BE(3600, 0);
      ttl.writeUInt32BE(7200, 4);
      const resp = buildBinaryResponse({
        command: 39,
        subcommand: 3,
        sequence: seq,
        replyCode: 0,
        tlvs: [mkTlv(10, Buffer.from('A2_FLOW_1')), mkTlv(16, Buffer.from('PIN_FLOW_1')), mkTlv(14, ttl)],
      });
      return new Response(teaEncrypt(resp, key).toString('base64'), {status: 200});
    },
  });

  let current = null;
  const manager = createActionManager({
    engine,
    startPortal: async () => ({
      port: 5556,
      desktopUrl: 'http://127.0.0.1:5556/a/j/',
      pathPrefix: '/a/j/',
      allowHost() {},
      setStage(name) {
        events.push(`stage:${name}`);
        let resolve;
        const promise = new Promise(res => { resolve = res; });
        current = {name, resolve};
        return {promise};
      },
      setTerminal() {},
      async close() {},
    }),
    jdPreflight: async () => {
      events.push('preflight');
      return {
        state: 'challenge_required',
        sid: 'SID_FLOW',
        profile: {uuid: 'uuid-1', guidVersionHex: '000100010000000d0020', guidHex: 'B'.repeat(32)},
        jcap: {scriptUrl: 'https://jcap.jd.test/app.js', proxyHost: 'jcap.jd.test', proxyPathPrefix: '/cgi-bin/'},
      };
    },
    jdJump: async () => {
      events.push('jump');
      return {state: 'ready', channel: 'jd.business', cookieCount: 2};
    },
  });

  try {
    const act = await manager.startLogin({channel: 'jd.app'});
    const pwBuf = Buffer.from('JdSecretPass!');
    current.resolve({account: 'jd_user', secretBuf: pwBuf, mode: 'password'});
    let snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    while (snap.stage !== 'captcha') snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    const vtBuf = Buffer.from('VT_TOKEN_XYZ');
    current.resolve({vtBuf});
    while (snap.status !== 'completed') snap = await manager.poll({actionId: act.actionId, waitSec: 1});
    assert.equal(snap.result.state, 'signed_in');
    assert.equal(snap.result.businessSession.state, 'ready');
    assert.ok(pwBuf.every(b => b === 0), 'password buffer zeroed');
    assert.ok(vtBuf.every(b => b === 0), 'verifyToken buffer zeroed');
    assert.deepEqual(events, ['stage:credentials', 'preflight', 'stage:captcha', 'prepare:login', 'jump']);
  } finally {
    await manager.shutdown();
    await rm(dir, {recursive: true, force: true});
  }
});
