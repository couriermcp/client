import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  extractCaretSfPointCode,
  looksLikeSfPickupForJd,
  normalizeSfPointCode,
  stripSfAddressDecorators,
} from '../src/core/sf-points-guard.mjs';
import {parseLocalChatOrders} from '../src/adapters/desk/chat-parser.mjs';
import {packingSpec} from '../src/print/pipeline.mjs';
import {evaluateAutoGate, validateCustomerPayload} from '../src/core/watch.mjs';
import {webSendPlan} from '../src/carriers/jd-web.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {createDefaultConfig, CLIENT_CAPABILITIES} from '../src/core/config-store.mjs';
import {handleMcpJsonRpc} from '../src/adapters/mcp/protocol.mjs';
import {REMOTE_TOOLS, SF_PICKUP_CAP} from '../src/core/remote-mcp.mjs';

test('sf-points-guard: normalizes codes, strips decorators, blocks SF codes on JD, allows street near SF station', () => {
  assert.equal(normalizeSfPointCode(' h852bb86p '), 'H852BB86P');
  assert.equal(normalizeSfPointCode('^852M^'), '852M');
  assert.equal(normalizeSfPointCode('85291234567'), '');
  assert.equal(extractCaretSfPointCode('青衣長發邨地下 ^H852BB86P^'), 'H852BB86P');
  assert.equal(stripSfAddressDecorators('青衣長發邨地下* ^H852BB86P^'), '青衣長發邨地下');

  assert.equal(looksLikeSfPickupForJd({pickupPointCode: 'H852BB86P'}).blocked, true);
  assert.equal(looksLikeSfPickupForJd({address: 'H852BB86P'}).blocked, true);
  assert.equal(looksLikeSfPickupForJd({address: '852M'}).blocked, true);
  assert.equal(looksLikeSfPickupForJd({address: '青衣長發邨 ^H852BB86P^'}).blocked, true);
  assert.equal(looksLikeSfPickupForJd({address: '彌敦道1號地下 (順豐站對面)'}).blocked, false);
  assert.equal(looksLikeSfPickupForJd({address: '旺角彌敦道688號 聯絡85291234567'}).blocked, false);
});

test('jd-web webSendPlan rejects SF pickup point codes with jd_sf_pickup_point_unsupported', () => {
  assert.throws(
    () => webSendPlan({
      payMethod: 'cash',
      sender: {name: '寄件人', phone: '91234567', address: '中環1號', district: '中西區'},
      recipient: {name: '收件人', phone: '98765432', pickupPointCode: 'H852BB86P'},
    }, {}),
    err => err.code === 'jd_sf_pickup_point_unsupported',
  );
  assert.throws(
    () => webSendPlan({
      payMethod: 'cash',
      sender: {name: '寄件人', phone: '91234567', address: '中環1號', district: '中西區'},
      recipient: {name: '收件人', phone: '98765432', address: '852M'},
    }, {}),
    err => err.code === 'jd_sf_pickup_point_unsupported',
  );
});

test('chat-parser: parses SF locker/station codes, requires colon for English labels, strips codes before phone detection', () => {
  const orders = parseLocalChatOrders([
    '陳大文 9123 4567\nH852BB86P',
    '---',
    '李小明 98765432',
    '順豐站：852M',
    '---',
    'Amy 61234567',
    'station: 852AB',
    '---',
    'Bob 62345678',
    'Flat 5A, Next to MTR station, 12 Nathan Road',
  ].join('\n'));

  assert.equal(orders.length, 4);
  assert.equal(orders[0].recipient.pickupPointCode, 'H852BB86P');
  assert.equal(orders[0].recipient.phone, '91234567');
  assert.equal(orders[0].readyForDraft, true);

  assert.equal(orders[1].recipient.pickupPointCode, '852M');
  assert.equal(orders[1].recipient.phone, '98765432');
  assert.equal(orders[1].readyForDraft, true);

  assert.equal(orders[2].recipient.pickupPointCode, '852AB');
  assert.equal(orders[2].readyForDraft, true);

  // "station" without colon and no code must remain a door address
  assert.ok(!orders[3].recipient.pickupPointCode);
  assert.match(orders[3].recipient.address, /MTR station/);
});

test('watch: validateCustomerPayload validates self_pickup codes and evaluateAutoGate blocks restricted_pickup_point', () => {
  const validPickup = validateCustomerPayload({
    v: 1, name: '陳大文', phone: '91234567', district: '葵青區',
    address: '青衣長發邨 ^H852BB86P^', deliveryMode: 'self_pickup', pickupPointCode: 'H852BB86P',
  });
  assert.equal(validPickup.deliveryMode, 'self_pickup');
  assert.equal(validPickup.pickupPointCode, 'H852BB86P');

  assert.throws(
    () => validateCustomerPayload({
      v: 1, name: '陳大文', phone: '91234567', district: '葵青區',
      address: '青衣長發邨', deliveryMode: 'self_pickup', pickupPointCode: 'INVALID',
    }),
    /pickup/i,
  );

  const baseGate = {
    config: {approvalMode: 'auto'},
    job: {createdBy: 'pc', link: {autoPrintRequested: true}},
    keys: {phones: {}},
    quote: {amountHkd: 28},
    sessionActive: true,
    printerReady: true,
  };
  assert.deepEqual(evaluateAutoGate({...baseGate, pickupPoint: {serviceCode: 'H852BB86P', restricted: false}}), {ok: true, reasons: []});
  assert.deepEqual(evaluateAutoGate({...baseGate, pickupPoint: {serviceCode: 'H852RES01', restricted: true}}), {ok: false, reasons: ['restricted_pickup_point']});
});

test('packingSpec renders clean 自取點 line and strips caret/asterisk decorators from address', () => {
  const spec = packingSpec({
    waybillNo: 'SF168800001234',
    items: [{name: '手沖咖啡濾杯', qty: 1}],
    recipient: {
      name: '陳大文',
      phone: '91234567',
      district: '葵青區',
      address: '新界青衣長發邨長發廣場地下* ^H852BB86P^',
      pickupPoint: {serviceCode: 'H852BB86P', name: '長發廣場順豐智能櫃', hkDistrict18: '葵青區'},
    },
    shopName: '阿May咖啡',
  });
  assert.ok(spec.recipientLines.some(l => l.includes('自取點：H852BB86P 長發廣場順豐智能櫃')), `lines: ${JSON.stringify(spec.recipientLines)}`);
  assert.ok(spec.recipientLines.every(l => !l.includes('^H852BB86P^') && !l.includes('*')), 'no raw caret or asterisk decorators on slip');
});

test('Stage A & B engine: commit refusal (books: false) marks failed_safe; JD draft blocks SF code; searchSfPoints proxies to Worker', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-sf-pickup-'));
  try {
    const workerFetchImpl = async (url) => {
      const path = new URL(url).pathname;
      if (path === '/v1/sf/points/search') {
        return new Response(JSON.stringify({
          ok: true,
          result: {total: 1, points: [{serviceCode: 'H852BB86P', kind: 'locker', name: '長發廣場智能櫃', hkDistrict18: '葵青區', address: '青衣長發邨', restricted: false}]},
        }), {status: 200, headers: {'content-type': 'application/json'}});
      }
      if (path === '/v1/sf/door/prepare') {
        return new Response(JSON.stringify({
          action: 'done',
          commitToken: 'ct-1',
          result: {
            state: 'prepared',
            deliveryMode: 'self_pickup',
            pickupPoint: {serviceCode: 'H852BB86P', kind: 'locker', name: '長發廣場智能櫃', hkDistrict18: '葵青區', address: '青衣長發邨', restricted: false},
            quote: {amountHkd: 28, price: 28},
            key: 'job-sf-1',
          },
        }), {status: 200, headers: {'content-type': 'application/json'}});
      }
      if (path === '/v1/sf/door/commit') {
        return new Response(JSON.stringify({
          action: 'done',
          result: {ok: false, books: false, state: 'pickup_point_unroutable', stop: 'pickup_point_unroutable', next: 'Pick another point.'},
        }), {status: 200, headers: {'content-type': 'application/json'}});
      }
      return new Response(JSON.stringify({ok: false, error: {code: 'not_found', message: path}}), {status: 404, headers: {'content-type': 'application/json'}});
    };

    const engine = new CourierEngine({
      dataDir,
      workerFetchImpl,
      fetchImpl: async () => new Response('{}'),
      config: {
        ...createDefaultConfig(),
        apiUrl: 'http://127.0.0.1:8787',
        apiKey: 'cmcp_live_testkey',
        shopName: 'Test Shop',
        sender: {name: '寄件人', phone: '91234567', address: '中環皇后大道中1號', district: '中西區'},
      },
    });

    // Capabilities & tool parity
    assert.ok(CLIENT_CAPABILITIES.includes('sf.pickup.v1'));
    assert.equal(SF_PICKUP_CAP, 'sf.pickup.v1');
    assert.ok(REMOTE_TOOLS.couriermcp_sf_search_points);

    // Search points via engine and local MCP
    const searchRes = await engine.searchSfPoints({code: 'H852BB86P'});
    assert.equal(searchRes.points[0].serviceCode, 'H852BB86P');
    const mcpSearch = await handleMcpJsonRpc(engine, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {name: 'couriermcp_sf_search_points', arguments: {code: 'H852BB86P'}},
    });
    assert.ok(!mcpSearch.result.isError);
    assert.equal(mcpSearch.result.structuredContent.points[0].serviceCode, 'H852BB86P');

    // JD draft rejects SF pickup point code locally before calling Worker
    await assert.rejects(
      () => engine.draftShipment({
        carrier: 'jd', weightKg: 1, cargoName: '咖啡',
        recipient: {name: '陳大文', phone: '98765432', pickupPointCode: 'H852BB86P'},
      }),
      err => err.code === 'jd_sf_pickup_point_unsupported',
    );

    // SF self-pickup draft succeeds & commit refusal becomes book_rejected + local job failed_safe
    const draft = await engine.draftShipment({
      carrier: 'sf', weightKg: 1, cargoName: '咖啡', payMethod: 'receiver', reference: 'REF-SF-1',
      recipient: {name: '陳大文', phone: '98765432', pickupPointCode: 'H852BB86P'},
    });
    assert.equal(draft.summary.state, 'prepared');
    assert.equal(draft.summary.pickupPoint.serviceCode, 'H852BB86P');

    const commit = await engine.commitShipment({draftId: draft.draftId});
    assert.equal(commit.result.books, false);
    assert.equal(commit.result.state, 'book_rejected');
    const localJob = await engine.safety.getJob('sf', 'REF-SF-1');
    assert.equal(localJob.state, 'failed_safe');
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
});
