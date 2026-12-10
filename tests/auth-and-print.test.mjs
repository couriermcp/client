import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {ingestSfWebsiteCookies, startSfQrLogin} from '../src/auth/sf-auth.mjs';
import {startJdLocalLogin} from '../src/auth/jd-auth.mjs';
import {teaEncrypt} from '../src/core/packet-sealer.mjs';

test('SF QR login keeps HTMSESSION & member cookies strictly local', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-sf-qr-'));
  const workerSaw = [];
  const config = {...createDefaultConfig(), apiUrl: 'http://worker.local', apiKey: 'cmcp_live_1'};

  const engine = new CourierEngine({
    dataDir: dir,
    config,
    workerFetchImpl: async (_url, init) => {
      workerSaw.push(init.body || '');
      const req = JSON.parse(init.body || '{}');
      return new Response(JSON.stringify({
        ok: true,
        action: 'http_request',
        request: {
          id: req.stage,
          carrier: 'sf',
          authChannel: 'sf.none',
          localCookies: req.stage === 'loginCheck' ? ['HTMSESSION'] : undefined,
          method: 'GET',
          url: `https://sf.mock/${req.stage}`,
          headers: {sign: 'worker_signed'},
        },
      }), {status: 200});
    },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/getqrcode')) {
        return new Response(JSON.stringify({result: {qrCode: 'iVBORw0KGgo='}}), {
          status: 200,
          headers: {'set-cookie': 'HTMSESSION=SECRET_QR_TOKEN_9999; Path=/'},
        });
      }
      assert.equal(init.headers.Cookie, 'HTMSESSION=SECRET_QR_TOKEN_9999');
      return new Response(JSON.stringify({result: {status: 3}}), {
        status: 200,
        headers: {'set-cookie': 'loginUser=SECRET_SF_MEMBER_7777; Max-Age=604800'},
      });
    },
  });

  let portal = null;
  try {
    portal = await startSfQrLogin({engine});
    assert.match(portal.url, /^http:\/\/127\.0\.0\.1:\d+\/a\/[0-9a-f]{64}\/$/);
    const statusRes = await fetch(`${portal.url}status`);
    assert.equal(statusRes.status, 200);
    const html = await statusRes.text();
    assert.match(html, /SF Express Hong Kong session saved locally/);

    const status = await engine.sessions.assessStatus();
    assert.equal(status.sf.website.state, 'active');
    assert.equal(workerSaw.join('').includes('SECRET_QR_TOKEN_9999'), false);
    assert.equal(workerSaw.join('').includes('SECRET_SF_MEMBER_7777'), false);
  } finally {
    if (portal) await portal.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('SF Chrome fallback ingestSfWebsiteCookies validates loginUser', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-sf-fb-'));
  const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
  try {
    await assert.rejects(
      () => ingestSfWebsiteCookies({sessionStore: engine.sessions, setCookieHeaders: ['foo=bar']}),
      err => err.code === 'sf_member_cookie_missing',
    );
    const res = await ingestSfWebsiteCookies({
      sessionStore: engine.sessions,
      setCookieHeaders: ['loginUser=CHROME_COOKIE_8888; Max-Age=604800'],
    });
    assert.equal(res.saved, true);
    const st = await engine.sessions.assessStatus();
    assert.equal(st.sf.website.state, 'active');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('JD Option B Local Action Portal login seals password locally and never leaks to Worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-jd-optb-'));
  const workerSaw = [];
  const config = {...createDefaultConfig(), apiUrl: 'http://worker.local', apiKey: 'cmcp_live_1'};

  const engine = new CourierEngine({
    dataDir: dir,
    config,
    workerFetchImpl: async (url, init) => {
      workerSaw.push(init.body || '');
      if (url.endsWith('/v1/jd/auth/prepare')) {
        const prefix = Buffer.alloc(31);
        const suffix = Buffer.from([0x00, 0x97, 0x00, 0x04, 0, 0, 0, 4]);
        return new Response(JSON.stringify({
          ok: true,
          action: 'packet_seal',
          stepToken: 'jd_step_1',
          nextEndpoint: '/v1/jd/auth/parse',
          seal: {
            targetUrl: 'https://jd.mock/login',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            cipher: 'tea_v1_prefix16',
            prefixBase64: prefix.toString('base64'),
            suffixBase64: suffix.toString('base64'),
            localSlots: [{kind: 'username_md5_password_tlv', tag: 2}],
          },
        }), {status: 200});
      }
      const parsed = JSON.parse(init.body || '{}');
      return new Response(JSON.stringify({ok: true, action: 'done', result: parsed.nonSecret}), {status: 200});
    },
    fetchImpl: async (_url, init) => {
      const raw = Buffer.from(init.body, 'base64');
      const key = raw.subarray(0, 16);
      const hdr = Buffer.alloc(31);
      hdr.writeInt8(0, 30);
      const mkTlv = (t, v) => {
        const h = Buffer.alloc(4);
        h.writeUInt16BE(t, 0);
        h.writeUInt16BE(v.length, 2);
        return Buffer.concat([h, v]);
      };
      const respPlain = Buffer.concat([
        hdr,
        mkTlv(10, Buffer.from('JD_LOCAL_A2_SECRET_5555')),
        mkTlv(16, Buffer.from('JD_LOCAL_PIN_5555')),
      ]);
      respPlain.writeUInt16BE(respPlain.length, 0);
      return new Response(teaEncrypt(respPlain, key).toString('base64'), {status: 200});
    },
  });

  let portal = null;
  try {
    portal = await startJdLocalLogin({engine});
    const pageHtml = await (await fetch(portal.url)).text();
    const csrfMatch = /name="csrf" value="([^"]+)"/.exec(pageHtml);
    assert.ok(csrfMatch, 'CSRF hidden field required');

    const submitRes = await fetch(`${portal.url}submit`, {
      method: 'POST',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({
        csrf: csrfMatch[1],
        username: 'shop_owner_hk',
        password: 'VERY_SECRET_PASSWORD_1234',
      }).toString(),
      redirect: 'manual',
    });
    assert.equal(submitRes.status, 303);

    const st = await engine.sessions.assessStatus();
    assert.equal(st.jd.app.state, 'active');

    const allWorkerText = workerSaw.join('');
    assert.equal(allWorkerText.includes('VERY_SECRET_PASSWORD_1234'), false);
    assert.equal(allWorkerText.includes('JD_LOCAL_A2_SECRET_5555'), false);
    assert.equal(allWorkerText.includes('JD_LOCAL_PIN_5555'), false);
  } finally {
    if (portal) await portal.close();
    await rm(dir, {recursive: true, force: true});
  }
});
