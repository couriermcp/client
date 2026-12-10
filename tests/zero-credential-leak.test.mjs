import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertCleanWorkerEgress} from '../src/core/egress-guard.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {createDefaultConfig} from '../src/core/config-store.mjs';

test('egress firewall rejects every Tier-1 credential key and cookie header', () => {
  const forbiddenBodies = [
    {password: 'secret123'},
    {nested: {a2: 'TOKEN_A2_VALUE'}},
    {deep: [{wjmpkey: 'JUMP_SECRET'}]},
    {auth: {loginUser: 'SF_USER_COOKIE'}},
    {raw: 'Cookie: loginUser=abc123456; remember-me=xyz987654'},
    {text: 'ws_key=JD_SECRET_A2_TOKEN'},
  ];

  for (const body of forbiddenBodies) {
    assert.throws(
      () => assertCleanWorkerEgress({body}),
      err => err.code === 'credential_egress_blocked',
    );
  }

  assert.throws(
    () => assertCleanWorkerEgress({headers: {Cookie: 'HTMSESSION=abcdef123456'}}),
    err => err.code === 'credential_egress_blocked',
  );
});

test('canary sentinel test: active local session secrets NEVER reach stateless Worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-canary-'));
  try {
    const SF_CANARY = 'SENTINEL_SF_LOGINUSER_9988776655';
    const JD_A2_CANARY = 'SENTINEL_JD_A2_SECRET_1122334455';
    const workerPayloads = [];

    const config = {...createDefaultConfig(), apiUrl: 'http://worker.local', apiKey: 'cmcp_live_testkey'};
    const engine = new CourierEngine({
      dataDir: dir,
      config,
      workerFetchImpl: async (_url, init) => {
        workerPayloads.push({headers: init.headers, body: init.body || ''});
        const parsed = JSON.parse(init.body || '{}');
        if (!parsed.stepToken) {
          return new Response(JSON.stringify({
            ok: true,
            action: 'http_request',
            stepToken: 'step_1',
            nextEndpoint: '/v1/sf/door/prepare',
            request: {
              id: 'sf_step_1',
              carrier: 'sf',
              authChannel: 'sf.website',
              method: 'POST',
              url: 'https://carrier.mock/prepare',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({city: 'HK'}),
            },
          }), {status: 200});
        }
        return new Response(JSON.stringify({
          ok: true,
          action: 'done',
          result: {quote: {amountHkd: 36}, summary: {carrier: 'sf'}},
        }), {status: 200});
      },
      fetchImpl: async (_url, init) => {
        // Carrier receives local cookie strictly from user's machine!
        assert.match(init.headers.Cookie, new RegExp(SF_CANARY));
        // Carrier even tries to echo a forbidden field + Set-Cookie; client must strip both!
        return new Response(JSON.stringify({
          success: true,
          quote: 36,
          loginUser: SF_CANARY,
          a2: JD_A2_CANARY,
        }), {
          status: 200,
          headers: {'set-cookie': `remember-me=REFRESHED_${SF_CANARY}; Max-Age=604800`},
        });
      },
    });

    await engine.sessions.saveCookieJar('sf.website', [{name: 'loginUser', value: SF_CANARY}]);
    await engine.sessions.saveSession('jd.app', {a2: JD_A2_CANARY, pin: 'LOCAL_PIN_SECRET'});

    const draft = await engine.draftShipment({
      carrier: 'sf',
      payMethod: 'sender',
      recipient: {name: 'Chan Tai Man', phone: '91234567', address: 'Kwun Tong Rd'},
    });
    assert.ok(draft.draftId.startsWith('draft_'));
    assert.equal(workerPayloads.length, 2);

    const serialized = JSON.stringify(workerPayloads);
    assert.equal(serialized.includes(SF_CANARY), false, 'SF canary leaked to Worker!');
    assert.equal(serialized.includes(JD_A2_CANARY), false, 'JD canary leaked to Worker!');
    assert.equal(serialized.includes('LOCAL_PIN_SECRET'), false, 'JD PIN leaked to Worker!');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
