import test from 'node:test';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import vm from 'node:vm';
import {pageCall} from '../src/browser/cdp.mjs';
import {
  cancelWebWaybill,
  normalizeJdPayMethod,
  resolveJdBookChannel,
  resolveWebDistricts,
  runWebSend,
  sendFillScript,
  trackFirst,
  trackQueryScript,
  trackWebWaybill,
  webSendPlan,
  webSubmitOutcome,
} from '../src/carriers/jd-web.mjs';
import {FakeRelay, makeShop} from './relay-fakes.mjs';
import {testWebConfig} from './web-config-fixture.mjs';

const JD = 'JDX000000000777';
const plain = value => JSON.parse(JSON.stringify(value));

const input = (overrides = {}) => ({
  carrier: 'jd',
  payMethod: 'cash',
  reference: 'order-1',
  weightKg: 1.2,
  cargoName: '咖啡豆',
  sender: {name: '阿May', phone: '+852 6123 4567', address: '香港九龍觀塘道 1 號', district: '觀塘區'},
  recipient: {name: '陳大文', phone: '91234567', address: '香港沙田大圍道 2 號', district: '沙田區'},
  ...overrides,
});

test('pay methods: sender/monthly stay on jd.app; cash and receiver-pay go to jd.web_send', () => {
  assert.equal(normalizeJdPayMethod('sender'), 'monthly');
  assert.equal(normalizeJdPayMethod(undefined), 'monthly');
  assert.equal(resolveJdBookChannel({payMethod: 'sender'}), 'app');
  assert.equal(resolveJdBookChannel({payMethod: 'monthly'}), 'app');
  assert.equal(resolveJdBookChannel({payMethod: 'cash'}), 'web');
  assert.equal(resolveJdBookChannel({payMethod: 'receiver'}), 'web');
  assert.equal(resolveJdBookChannel({payMethod: 'cash', bookChannel: 'web'}), 'web');
  assert.throws(() => resolveJdBookChannel({payMethod: 'sender', bookChannel: 'web'}), {code: 'web_monthly_unavailable', notSent: true});
  assert.throws(() => resolveJdBookChannel({payMethod: 'cash', bookChannel: 'app'}), {code: 'validation_error'});
  assert.throws(() => resolveJdBookChannel({payMethod: 'bitcoin'}), {code: 'validation_error'});
});

test('webSendPlan: labels from the signed config, HK mobiles, minimum volume, and precise gaps', () => {
  const config = testWebConfig();
  const plan = webSendPlan(input(), config);
  assert.deepEqual([plan.channel, plan.payMethod, plan.payLabel, plan.productNeedle], ['jd.web_send', 'cash', '寄付現結', '標快']);
  assert.equal(plan.sender.mobile, '61234567');
  assert.deepEqual(plan.cargo.volume, {value: 0.001, unit: 'm³', defaulted: true});
  assert.equal(webSendPlan(input({payMethod: 'receiver', service: 'express', volumeCm3: 6000}), config).payLabel, '到付');
  assert.equal(webSendPlan(input({service: 'express'}), config).productNeedle, '特快');
  assert.deepEqual(webSendPlan(input({volumeCm3: 6000}), config).cargo.volume, {value: 0.006, unit: 'm³', defaulted: false});
  assert.throws(() => webSendPlan(input({volumeM3: 0.0001}), config), {code: 'web_volume_below_minimum'});
  assert.throws(() => webSendPlan(input({payMethod: 'sender'}), config), {code: 'book_channel_invalid'});
  assert.throws(() => webSendPlan(input({weightKg: 0, cargoName: ''}), config), err => err.code === 'parcel_required' && err.missing.join() === 'cargo.name,cargo.weight' && err.notSent);
  assert.throws(() => webSendPlan(input({recipient: {name: '陳', phone: '123', address: ''}}), config), err => err.missing.join() === 'recipient.address,recipient.phone');
  assert.equal(webSendPlan(input({cargoName: undefined, items: [{name: '濾杯', qty: 1}, '豆']}), config).cargo.name, '濾杯、豆');
});

test('districts: a missing district is resolved or stops as web_district_uncommitted before the form opens', async () => {
  const plan = webSendPlan(input({recipient: {name: '陳大文', phone: '91234567', address: '大圍道 2 號'}}), testWebConfig());
  await assert.rejects(resolveWebDistricts(structuredClone(plan), null), {code: 'web_district_uncommitted', notSent: true});
  const resolved = structuredClone(plan);
  const evidence = await resolveWebDistricts(resolved, async () => ({district: '沙田區', match: {street: '大圍道', names: []}, provider: 'als'}));
  assert.equal(resolved.receiver.district, '沙田區');
  assert.deepEqual(resolved.receiver.townHints, ['大圍道']);
  assert.deepEqual(evidence, {receiver: {district: '沙田區', provider: 'als'}});
});

test('fill guard: blockedSubmitText clicks are swallowed and counted in window.__blockedSubmit', async () => {
  let clicked = 0;
  class HTMLElement { click() { clicked++; } }
  const window = {};
  const context = {
    window, HTMLElement, location: {href: 'https://www.jdl.com/zh-HK/send/'}, Date,
    document: {querySelectorAll: () => [], querySelector: () => null, body: {innerText: ''}},
    setTimeout: fn => setImmediate(fn),
  };
  const config = testWebConfig();
  const plan = webSendPlan(input(), config);
  const filled = plain(await vm.runInNewContext(pageCall(sendFillScript, config.send, plan), context));
  assert.deepEqual([filled.orderForm, filled.pageApi, filled.blocked, filled.formComplete], [false, false, 0, false]);
  const submit = Object.assign(new HTMLElement(), {innerText: ' 提交 訂單 '});
  const other = Object.assign(new HTMLElement(), {innerText: '下一步'});
  submit.click();
  other.click();
  assert.equal(window.__blockedSubmit, 1);
  assert.equal(clicked, 1, 'only the non-submit click went through');
  window.__couriermcpAllowSubmit = true;
  submit.click();
  assert.equal(clicked, 2);
});

test('webSubmitOutcome: stops vs created vs uncertain', () => {
  assert.deepEqual(webSubmitOutcome({clicked: false, message: '請填寫'}), {kind: 'stop', error: 'web_form_incomplete', detail: '請填寫'});
  assert.equal(webSubmitOutcome({clicked: false}).error, 'web_submit_unavailable');
  assert.equal(webSubmitOutcome({clicked: true, sent: false, message: '地址有誤'}).error, 'web_submit_rejected');
  assert.deepEqual(webSubmitOutcome({clicked: true, sent: true, deliveryId: JD}), {kind: 'created', deliveryId: JD});
  assert.equal(webSubmitOutcome({clicked: true, sent: true, statusCode: 5, message: 'risk'}).error, 'web_submit_rejected');
  assert.deepEqual(webSubmitOutcome({clicked: true, sent: true, href: 'https://www.jdl.com/x', statusCode: null, message: null}), {kind: 'uncertain', evidence: {href: 'https://www.jdl.com/x', statusCode: null, message: null}});
});

const GOOD_FILL = {
  href: 'https://www.jdl.com/zh-HK/send/', senderRegion: '中國香港 觀塘區 觀塘', receiverRegion: '中國香港 沙田區 大圍', goodsType: '咖啡',
  product: '京東標快', extra: '', pay: '付款方式 寄付現結 到付', ship: '', formComplete: true, orderError: '', blocked: 0, orderForm: true, pageApi: true, riskToken: true,
};

function sendPage({session = {href: 'https://www.jdl.com/zh-HK/send/', password: false, orderType: '2', hant: true}, fill = GOOD_FILL, click = {clicked: true, sent: true, deliveryId: JD}, codes = () => []} = {}) {
  const evaluated = [];
  return {
    evaluated,
    async navigate(url) { evaluated.push(['navigate', url]); },
    async evaluate(expression) {
      const name = expression.match(/^\((?:async )?function (\w+)/)[1];
      evaluated.push([name]);
      if (name === 'sendSessionScript') return typeof session === 'function' ? session() : session;
      if (name === 'sendFillScript') return fill;
      if (name === 'codesScript') return codes();
      if (name === 'sendSubmitScript') {
        if (click instanceof Error) throw click;
        return click;
      }
      throw new Error(`unexpected ${name}`);
    },
  };
}

test('runWebSend: dry fill never submits; submit calls onSubmitting once and returns created', async () => {
  const config = testWebConfig();
  const plan = webSendPlan(input(), config);
  const dryPage = sendPage();
  const dry = await runWebSend(dryPage, plan, config, {submit: false});
  assert.deepEqual([dry.state, dry.books, dry.channel, dry.payLabel, dry.formComplete], ['dry_fill', false, 'jd.web_send', '寄付現結', true]);
  assert.equal(dryPage.evaluated.some(([name]) => name === 'sendSubmitScript'), false);
  assert.deepEqual(dryPage.evaluated[0], ['navigate', config.send.url]);

  let submitting = 0;
  const created = await runWebSend(sendPage(), plan, config, {submit: true, onSubmitting: () => { submitting++; }});
  assert.deepEqual([created.state, created.waybillNo, created.books], ['created', JD, true]);
  assert.equal(submitting, 1);

  // No id in the click answer: a fresh waybill on the page counts.
  let reads = 0;
  const polled = await runWebSend(sendPage({click: {clicked: true, sent: true}, codes: () => (reads++ === 0 ? ['JDX000000000001'] : ['JDX000000000001', JD])}), plan, config, {submit: true});
  assert.equal(polled.waybillNo, JD);
});

test('runWebSend: every pre-click problem is a notSent stop; a click without an id is book_uncertain', async () => {
  const config = testWebConfig();
  const plan = webSendPlan(input(), config);
  const stops = [
    [{session: {href: 'https://passport.jdl.com/login', password: true}}, 'send_session_expired'],
    [{session: {href: 'https://www.jdl.com/', password: false, orderType: '1'}}, 'web_order_type_mismatch'],
    [{fill: {...GOOD_FILL, pageApi: false}}, 'web_page_changed'],
    [{fill: {...GOOD_FILL, receiverRegion: '中國香港'}}, 'web_district_uncommitted'],
    [{fill: {...GOOD_FILL, goodsType: ''}}, 'web_goods_type_unmatched'],
    [{fill: {...GOOD_FILL, product: '京東特快'}}, 'product_unavailable'],
    [{fill: {...GOOD_FILL, pay: '付款方式 到付'}}, 'pay_method_unsupported'],
    [{fill: {...GOOD_FILL, blocked: 1}}, 'web_submit_blocked'],
    [{fill: {...GOOD_FILL, formComplete: false, orderError: '請選擇物品'}}, 'web_form_incomplete'],
    [{click: {clicked: true, sent: false, message: '系統繁忙'}}, 'web_submit_rejected'],
  ];
  for (const [options, code] of stops) {
    let submitting = 0;
    await assert.rejects(runWebSend(sendPage(options), plan, config, {submit: true, onSubmitting: () => { submitting++; }}), {code, notSent: true}, code);
    if (code !== 'web_submit_rejected') assert.equal(submitting, 0, `${code} stops before the click`);
  }
  const uncertain = await runWebSend(sendPage({click: {clicked: true, sent: true, href: 'https://www.jdl.com/x', statusCode: null}}), plan, config, {submit: true, waitMs: 20, pollMs: 5});
  assert.deepEqual([uncertain.state, uncertain.books, uncertain.evidence.href], ['book_uncertain', true, 'https://www.jdl.com/x']);
  const timedOut = await runWebSend(sendPage({click: Object.assign(new Error('cdp_failed'), {code: 'cdp_failed'})}), plan, config, {submit: true});
  assert.equal(timedOut.state, 'book_uncertain');
});

test('track script: the order list search call, with $var substitution and status mapping', async () => {
  const config = testWebConfig();
  const requests = [];
  const window = {$nuxt: {$api: {proxy: {searchOrders: async request => {
    requests.push(request);
    return {sendData: {total: 2, orderInfos: [
      {ref: {waybillNo: JD}, base: {info: {orderStatus: 6, orderStatusName: '已取消'}}},
      {base: {customOrderNo: 'JDX000000000888', info: {orderStatus: 1, orderStatusName: '待攬件'}}},
      {base: {customOrderNo: 'not-a-waybill'}},
    ]}};
  }}}}};
  const result = plain(await vm.runInNewContext(pageCall(trackQueryScript, {...config.track, waybillExact: config.waybillPattern}, {searchKey: JD, pageNum: 1}), {window, setTimeout, Date}));
  assert.deepEqual(plain(requests[0]), {baseCondition: {searchKey: JD}, pageInfo: {pageNum: 1, pageSize: 10}});
  assert.deepEqual(result, {state: 'ok', total: 2, rows: [
    {waybillNo: JD, status: 6, statusName: '已取消', cancelled: true},
    {waybillNo: 'JDX000000000888', status: 1, statusName: '待攬件', cancelled: false},
  ]});
});

function listPage(script) {
  const evaluated = [];
  return {
    evaluated,
    async navigate() {},
    async evaluate(expression) {
      const name = expression.match(/^\((?:async )?function (\w+)/)[1];
      evaluated.push(name);
      return script(name, evaluated.filter(n => n === name).length);
    },
  };
}

const row = (status, extra = {}) => ({state: 'ok', total: 1, rows: [{waybillNo: JD, status, statusName: '', cancelled: status === 6, ...extra}]});

test('web track: found, not_found after ruling out a login redirect, and result_not_unique', async () => {
  const config = testWebConfig();
  const found = await trackWebWaybill(listPage(name => (name === 'trackQueryScript' ? row(1) : null)), config, JD);
  assert.deepEqual([found.state, found.found, found.statusName, found.channel], ['sent', true, '待攬件', 'jd.web_send']);
  const missing = await trackWebWaybill(listPage(name => (name === 'trackQueryScript' ? {state: 'ok', total: 0, rows: []} : {href: 'https://www.jdl.com/', password: false, orderType: null})), config, JD);
  assert.equal(missing.state, 'not_found');
  await assert.rejects(trackWebWaybill(listPage(name => (name === 'trackQueryScript' ? {state: 'ok', total: 0, rows: []} : {href: 'https://passport.jdl.com/login', password: true})), config, JD), {code: 'send_session_expired'});
  await assert.rejects(trackWebWaybill(listPage(() => ({state: 'ok', total: 2, rows: [row(1).rows[0], row(1).rows[0]]})), config, JD), {code: 'result_not_unique'});
});

test('web cancel: verified only when the order list re-reads as cancelled', async () => {
  const config = testWebConfig();
  const confirm = (extra = {}) => ({confirmed: true, called: true, answerCode: 1, message: '取消成功', ...extra});
  const flow = ({before = row(1), search = {found: true, actions: 1}, answer = confirm(), after = row(6)} = {}) => listPage((name, n) => {
    if (name === 'trackQueryScript') return n === 1 ? before : after;
    if (name === 'cancelSearchScript') return search;
    if (name === 'cancelConfirmScript') {
      if (answer instanceof Error) throw answer;
      return answer;
    }
    return {href: 'https://www.jdl.com/', password: false};
  });

  const verified = await cancelWebWaybill(flow(), config, JD);
  assert.deepEqual([verified.state, verified.clicked], ['cancelled_verified', true]);
  const already = flow({before: row(6)});
  assert.deepEqual([(await cancelWebWaybill(already, config, JD)).state, already.evaluated.includes('cancelConfirmScript')], ['cancelled_verified', false]);
  assert.equal((await cancelWebWaybill(flow({after: row(1)}), config, JD)).state, 'cancel_unverified');
  assert.equal((await cancelWebWaybill(flow({answer: new Error('cdp_failed')}), config, JD)).state, 'cancel_unverified');
  await assert.rejects(cancelWebWaybill(flow({answer: confirm({answerCode: 0, answerMessage: '已攬件不可取消'})}), config, JD), {code: 'web_cancel_rejected', detail: '已攬件不可取消'});
  await assert.rejects(cancelWebWaybill(flow({search: {found: true, actions: 2}}), config, JD), {code: 'web_cancel_unavailable', notSent: true});
  await assert.rejects(cancelWebWaybill(flow({answer: {confirmed: false}}), config, JD), {code: 'web_cancel_unavailable'});
  await assert.rejects(cancelWebWaybill(flow({before: {state: 'ok', total: 0, rows: []}}), config, JD), {code: 'web_cancel_unavailable'});
});

test('trackFirst stops at the first channel that knows the waybill', async () => {
  const asked = [];
  const lookup = (channel, found) => ({channel, lookup: async () => { asked.push(channel); if (found === 'throw') throw Object.assign(new Error('x'), {code: 'send_session_expired'}); return {found, state: found ? 'sent' : 'not_found'}; }});
  const hit = await trackFirst(JD, [lookup('jd.app', false), lookup('jd.web_send', true), lookup('jd.portal', true)]);
  assert.deepEqual([hit.found, hit.channel, hit.queried], [true, 'jd.web_send', 2]);
  assert.deepEqual(asked, ['jd.app', 'jd.web_send']);
  const miss = await trackFirst(JD, [lookup('jd.app', 'throw'), lookup('jd.portal', false)]);
  assert.deepEqual(miss.misses, [{channel: 'jd.app', state: 'send_session_expired'}, {channel: 'jd.portal', state: 'not_found'}]);
  await assert.rejects(trackFirst('SF123', []), {code: 'invalid_tracking_code'});
});

class FakeJdWeb {
  constructor({book = null} = {}) {
    this.calls = [];
    this.bookImpl = book;
  }
  async preview(shipment) { this.calls.push(['preview', shipment.payMethod]); return {state: 'dry_fill', books: false, channel: 'jd.web_send', payLabel: '寄付現結'}; }
  async book(shipment, {onSubmitting}) {
    this.calls.push(['book', shipment.reference]);
    if (this.bookImpl) return this.bookImpl(onSubmitting);
    await onSubmitting();
    return {state: 'created', books: true, channel: 'jd.web_send', waybillNo: JD};
  }
  async track(code) { this.calls.push(['track', code]); return {state: 'sent', found: true, channel: 'jd.web_send', waybillNo: code, statusName: '待攬件'}; }
  async cancel(code) { this.calls.push(['cancel', code]); return {state: 'cancelled_verified', channel: 'jd.web_send', waybillNo: code}; }
}

test('engine routing: JD cash/receiver drafts are local web previews; commit, track and cancel stay on jd.web_send', async () => {
  const relay = new FakeRelay();
  const shop = await makeShop({relay});
  const web = new FakeJdWeb();
  shop.engine.jdWeb = web;
  try {
    const draft = await shop.engine.draftShipment(input());
    assert.deepEqual([draft.channel, draft.quote, draft.summary.state], ['jd.web_send', null, 'dry_fill']);
    assert.equal(relay.calls.some(call => call.path.startsWith('/v1/jd/')), false, 'the Worker never sees a web booking');

    await assert.rejects(shop.engine.commitShipment({draftId: draft.draftId, auto: true}), {code: 'approval_required'});
    const committed = await shop.engine.commitShipment({draftId: draft.draftId});
    assert.deepEqual([committed.result.state, committed.result.waybillNo], ['created', JD]);
    const job = await shop.engine.safety.getJob('jd', 'order-1');
    assert.deepEqual([job.state, job.channel, job.waybillNo], ['created', 'jd.web_send', JD]);

    const tracked = await shop.engine.trackShipment({carrier: 'jd', waybillNo: JD});
    assert.deepEqual([tracked.result.channel, tracked.result.queried], ['jd.web_send', 1]);

    const preview = await shop.engine.previewCancel({carrier: 'jd', waybillNo: JD});
    assert.equal(preview.channel, 'jd.web_send');
    const cancelled = await shop.engine.commitCancel({cancelPreviewId: preview.cancelPreviewId});
    assert.equal(cancelled.result.state, 'cancelled_verified');
    assert.equal((await shop.engine.safety.getJob('jd', 'order-1')).state, 'cancelled');
    assert.deepEqual(web.calls.map(([op]) => op), ['preview', 'book', 'track', 'cancel']);
    assert.equal(relay.calls.some(call => call.path.startsWith('/v1/jd/')), false);

    // Monthly JD bookings still go through the Worker's app channel.
    await shop.engine.draftShipment(input({payMethod: 'sender', reference: 'order-2'}));
    assert.ok(relay.calls.some(call => call.path === '/v1/jd/app/prepare'));
    await assert.rejects(shop.engine.draftShipment(input({payMethod: 'sender', bookChannel: 'web', reference: 'order-3'})), {code: 'web_monthly_unavailable'});
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});

test('engine web commit: a stop before the click is failed_safe; any failure after it locks book_uncertain', async () => {
  const shop = await makeShop();
  try {
    shop.engine.jdWeb = new FakeJdWeb({book: async () => { throw Object.assign(new Error('web_form_incomplete'), {code: 'web_form_incomplete', notSent: true}); }});
    const first = await shop.engine.draftShipment(input({reference: 'r-safe'}));
    await assert.rejects(shop.engine.commitShipment({draftId: first.draftId}), {code: 'web_form_incomplete'});
    assert.equal((await shop.engine.safety.getJob('jd', 'r-safe')).state, 'failed_safe');

    shop.engine.jdWeb = new FakeJdWeb({book: async onSubmitting => { await onSubmitting(); throw Object.assign(new Error('browser_exited'), {code: 'browser_exited'}); }});
    const second = await shop.engine.draftShipment(input({reference: 'r-late'}));
    await assert.rejects(shop.engine.commitShipment({draftId: second.draftId}), {code: 'browser_exited', carrierContacted: true});
    assert.equal((await shop.engine.safety.getJob('jd', 'r-late')).state, 'book_uncertain');

    shop.engine.jdWeb = new FakeJdWeb({book: async onSubmitting => { await onSubmitting(); return {state: 'book_uncertain', evidence: {href: 'https://www.jdl.com/x'}}; }});
    const third = await shop.engine.draftShipment(input({reference: 'r-unsure'}));
    assert.equal((await shop.engine.commitShipment({draftId: third.draftId})).result.state, 'book_uncertain');
    await assert.rejects(shop.engine.draftShipment(input({reference: 'r-unsure'})), {code: 'book_uncertain_locked'});
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});
