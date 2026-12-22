import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {access, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {initConfig} from '../src/core/config-store.mjs';
import * as E from '../src/core/e2ee.mjs';
import {RelayWatcher, createPairing, evaluateAutoGate, revokePhones, validateCustomerPayload} from '../src/core/watch.mjs';
import {runtimePaths} from '../src/core/paths.mjs';
import {FakePhone, FakeRelay, RID, RecordingPrinter, customerOrder, makeShop} from './relay-fakes.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'couriermcp.mjs');

async function pairedShop({relay, config, printer = new RecordingPrinter(), sfSession} = {}) {
  const shop = await makeShop({relay, config, sfSession});
  const watcher = new RelayWatcher({dataDir: shop.dataDir, engine: shop.engine, printer, useWebSocket: false});
  await watcher.start({connect: false});
  const {url} = await createPairing({watcher, label: 'iPhone'});
  const phone = await FakePhone.fromPairingUrl(url);
  const claim = await phone.call(watcher, shop.relay, 'pair.claim', {label: 'iPhone'});
  assert.equal(claim.ok, true, JSON.stringify(claim));
  await phone.useRoot(claim.result.rootKeyB64u);
  phone.statusKey = claim.result.statusKey;
  phone.token = claim.result.phoneToken;
  return {...shop, watcher, phone, printer, url, claim};
}

async function cleanup(ctx) {
  await ctx.watcher?.stop();
  await rm(ctx.dataDir, {recursive: true, force: true});
}

const settle = watcher => watcher.chain;

async function decryptStatus(phone, status) {
  const key = await E.importAesKey(E.fromB64u(phone.statusKey.keyB64u));
  return E.decryptBox(key, E.statusAad(phone.rid, status.linkId, status.statusKid, status.seq), status.box);
}

async function deliver(ctx, {autoPrintRequested = false, payload} = {}) {
  const made = await ctx.phone.makeLink({autoPrintRequested});
  const order = await customerOrder({phone: ctx.phone, ...made, publicKeyJwk: ctx.watcher.keys.publicKeyJwk, payload});
  await ctx.watcher.handleWork({orders: [order], rpcs: []});
  await settle(ctx.watcher);
  return {order, linkId: order.linkId};
}

const job = (ctx, linkId) => ctx.watcher.readJob(linkId);

test('pairing: single-use QR, 10-minute claimBy, pair.claim swaps token + root key', async () => {
  const ctx = await pairedShop();
  try {
    const add = ctx.relay.phoneOps.find(op => op.op === 'add');
    assert.ok(add.phone.claimBy - Date.now() <= E.PAIRING_TTL_MS);
    const rotate = ctx.relay.phoneOps.find(op => op.op === 'rotate_token');
    assert.equal(rotate.phone.phoneId, ctx.phone.phoneId);
    assert.notEqual(rotate.phone.tokenHashB64u, add.phone.tokenHashB64u);
    assert.equal(rotate.phone.tokenHashB64u, await E.phoneTokenHash(ctx.claim.result.phoneToken.split('.')[2]));
    assert.equal(ctx.claim.result.shopName, '阿May咖啡');
    assert.notEqual(ctx.claim.result.rootKeyB64u, E.parsePairingUrl(ctx.url).rootKeyB64u);

    const again = await FakePhone.fromPairingUrl(ctx.url);
    assert.equal((await again.call(ctx.watcher, ctx.relay, 'pc.ping')), null, 'old QR keys are dead after the claim');
    assert.equal((await ctx.phone.call(ctx.watcher, ctx.relay, 'pc.ping')).result.pong, true);
    assert.equal(JSON.stringify(ctx.relay.calls).includes(ctx.claim.result.rootKeyB64u), false, 'root keys only travel inside encrypted boxes');
  } finally {
    await cleanup(ctx);
  }
});

test('phone RPCs reject replays, stale timestamps and unpaired ops', async () => {
  const ctx = await pairedShop();
  try {
    const entry = await ctx.phone.rpcEntry('pc.ping');
    await ctx.watcher.handleWork({rpcs: [entry]});
    ctx.relay.replies.clear();
    await ctx.watcher.handleWork({rpcs: [entry]});
    assert.equal(ctx.relay.replies.size, 0, 'duplicate rpcId is ignored');
    const stale = await ctx.phone.call(ctx.watcher, ctx.relay, 'pc.ping', {}, {ts: Date.now() - 5 * 60 * 1000});
    assert.equal(stale.error.code, 'rpc_stale');
    const {url} = await createPairing({watcher: ctx.watcher});
    const pending = await FakePhone.fromPairingUrl(url);
    assert.equal((await pending.call(ctx.watcher, ctx.relay, 'catalog.get')).error.code, 'pairing_required');
  } finally {
    await cleanup(ctx);
  }
});

test('catalog.get / catalog.save round-trip with baseRev conflicts', async () => {
  const ctx = await pairedShop();
  try {
    const got = await ctx.phone.call(ctx.watcher, ctx.relay, 'catalog.get');
    assert.equal(got.result.catalog.rev, 0);
    assert.deepEqual(Object.keys(got.result.carrierStatus.sf).sort(), ['active', 'expiresAt']);
    assert.equal(got.result.carrierStatus.sf.active, true);
    assert.equal(got.result.kid, ctx.watcher.keys.kid);
    const saved = await ctx.phone.call(ctx.watcher, ctx.relay, 'catalog.save', {baseRev: 0, items: [{name: '手沖咖啡濾杯禮盒', weightGrams: 800}]});
    assert.equal(saved.result.catalog.rev, 1);
    const conflict = await ctx.phone.call(ctx.watcher, ctx.relay, 'catalog.save', {baseRev: 0, items: []});
    assert.equal(conflict.error.code, 'catalog_conflict');
    assert.equal(conflict.error.current.rev, 1);
    assert.equal(JSON.stringify(got).includes('SENTINEL_SF_LOGIN_COOKIE_123'), false);
  } finally {
    await cleanup(ctx);
  }
});

test('orders are persisted to inbox/<linkId>.json before the ack, then wait for confirmation', async () => {
  const ctx = await pairedShop();
  try {
    let persistedAtAck = null;
    ctx.relay.onAck = async body => {
      for (const ack of body.acks || []) {
        persistedAtAck = await access(join(runtimePaths(ctx.dataDir).inboxDir, `${ack.linkId}.json`)).then(() => true, () => false);
      }
    };
    const {linkId, order} = await deliver(ctx);
    assert.equal(persistedAtAck, true);
    assert.deepEqual(ctx.relay.acks[0], {linkId, leaseId: order.leaseId, outcome: 'stored', reason: null});
    const stored = await job(ctx, linkId);
    assert.equal(stored.state, 'awaiting_confirmation');
    assert.ok(stored.gateReasons.includes('approval_mode_confirm_each'));
    assert.equal(JSON.stringify(stored).includes('陳大文'), false, 'PII stays encrypted at rest in the inbox');

    const statuses = await Promise.all(ctx.relay.statuses.filter(s => s.linkId === linkId).map(s => decryptStatus(ctx.phone, s)));
    assert.deepEqual(statuses.map(s => s.state), ['received', 'awaiting_confirmation']);
    assert.equal(statuses[1].quoteHkd, 36);
    assert.deepEqual(statuses[1].recipient, {name: '陳大文', phone: '91234567', district: 'kwun_tong'});

    await ctx.watcher.handleWork({orders: [{...order, leaseId: E.randomId22()}]});
    assert.equal(ctx.relay.acks.length, 2, 'redelivery is re-acked');
    assert.equal(ctx.relay.calls.filter(c => c.path === '/v1/sf/door/prepare').length, 1, 'redelivery is not re-drafted');

    const approve = await ctx.phone.call(ctx.watcher, ctx.relay, 'order.approve', {linkId});
    assert.equal(approve.result.accepted, true);
    await settle(ctx.watcher);
    const done = await job(ctx, linkId);
    assert.deepEqual([done.state, done.waybillNo, done.print.state], ['printed', 'SF1688000001', 'printed']);
    assert.equal(ctx.printer.jobs.length, 1);
    const again = await ctx.phone.call(ctx.watcher, ctx.relay, 'order.approve', {linkId});
    assert.equal(again.result.accepted, false, 'approve is idempotent per linkId');
    await settle(ctx.watcher);
    assert.equal(ctx.printer.jobs.length, 1, 'never printed twice');

    await ctx.phone.call(ctx.watcher, ctx.relay, 'order.reprint', {linkId});
    await settle(ctx.watcher);
    assert.equal(ctx.printer.jobs.length, 2, 'explicit reprint is allowed');
    assert.equal(ctx.printer.jobs[1].allowReprint, true);
  } finally {
    await cleanup(ctx);
  }
});

test('tampered link metadata is rejected with mac_invalid and the ciphertext is dropped', async () => {
  const ctx = await pairedShop();
  try {
    const made = await ctx.phone.makeLink({autoPrintRequested: false});
    const order = await customerOrder({phone: ctx.phone, ...made, publicKeyJwk: ctx.watcher.keys.publicKeyJwk});
    order.link = {...order.link, autoPrintRequested: true};
    await ctx.watcher.handleWork({orders: [order]});
    assert.deepEqual([ctx.relay.acks[0].outcome, ctx.relay.acks[0].reason], ['rejected', 'mac_invalid']);
    const stored = await job(ctx, order.linkId);
    assert.deepEqual([stored.state, stored.envelope], ['rejected', null]);
  } finally {
    await cleanup(ctx);
  }
});

test('auto mode books and prints only when all five local gates pass', async () => {
  const ctx = await pairedShop({config: {approvalMode: 'auto'}});
  try {
    const notRequested = await deliver(ctx, {autoPrintRequested: false});
    assert.equal((await job(ctx, notRequested.linkId)).state, 'awaiting_confirmation');
    const auto = await deliver(ctx, {autoPrintRequested: true});
    assert.equal((await job(ctx, auto.linkId)).state, 'printed');
    assert.equal(ctx.printer.jobs.length, 1);
    ctx.printer.isReady = false;
    const noPrinter = await deliver(ctx, {autoPrintRequested: true});
    assert.deepEqual((await job(ctx, noPrinter.linkId)).gateReasons, ['printer_not_ready']);
  } finally {
    await cleanup(ctx);
  }

  const base = {config: {approvalMode: 'auto'}, job: {createdBy: 'p', link: {autoPrintRequested: true}}, keys: {phones: {p: {state: 'active'}}}, quote: {amountHkd: 30}, sessionActive: true, printerReady: true};
  assert.equal(evaluateAutoGate(base).ok, true);
  assert.deepEqual(evaluateAutoGate({...base, quote: null}).reasons, ['quote_missing']);
  assert.deepEqual(evaluateAutoGate({...base, keys: {phones: {p: {state: 'revoked'}}}}).reasons, ['creator_phone_revoked']);
  assert.deepEqual(evaluateAutoGate({...base, sessionActive: false}).reasons, ['carrier_session_inactive']);
});

test('an expired carrier session parks the order as blocked_session', async () => {
  const ctx = await pairedShop({sfSession: false});
  try {
    const {linkId} = await deliver(ctx);
    const stored = await job(ctx, linkId);
    assert.equal(stored.state, 'blocked_session');
    assert.equal(ctx.relay.calls.some(c => c.path === '/v1/sf/door/prepare'), false);
  } finally {
    await cleanup(ctx);
  }
});

test('a commit refused before the carrier is failed_safe, not book_uncertain', async () => {
  const relay = new FakeRelay({commitError: {code: 'rate_limited', message: 'slow down', retryable: true}});
  const ctx = await pairedShop({relay, config: {approvalMode: 'auto'}});
  try {
    const {linkId} = await deliver(ctx, {autoPrintRequested: true});
    assert.equal((await job(ctx, linkId)).state, 'failed_safe');
  } finally {
    await cleanup(ctx);
  }
});

test('revoked phones lose RPC access, their new links are rejected, and the status key rotates', async () => {
  const ctx = await pairedShop();
  try {
    const before = ctx.watcher.keys.statusKey.statusKid;
    const made = await ctx.phone.makeLink();
    await revokePhones({watcher: ctx.watcher, phoneId: ctx.phone.phoneId});
    assert.notEqual(ctx.watcher.keys.statusKey.statusKid, before);
    assert.equal(await ctx.phone.call(ctx.watcher, ctx.relay, 'pc.ping'), null);
    const order = await customerOrder({phone: ctx.phone, ...made, publicKeyJwk: ctx.watcher.keys.publicKeyJwk});
    await ctx.watcher.handleWork({orders: [order]});
    assert.equal(ctx.relay.acks.at(-1).reason, 'phone_revoked');
  } finally {
    await cleanup(ctx);
  }
});

test('startup crash recovery: booking -> book_uncertain, printing -> print_uncertain', async () => {
  const ctx = await pairedShop();
  try {
    const a = await deliver(ctx);
    const b = await deliver(ctx);
    const jobA = await job(ctx, a.linkId);
    await ctx.watcher.saveJob({...jobA, state: 'booking'});
    const jobB = await job(ctx, b.linkId);
    await ctx.watcher.saveJob({...jobB, state: 'booked', waybillNo: 'SF9', print: {state: 'printing'}});
    await ctx.engine.safety.saveJob('sf', `link:${a.linkId}`, {state: 'submitting'});
    await ctx.watcher.stop();

    const restarted = new RelayWatcher({dataDir: ctx.dataDir, engine: ctx.engine, printer: ctx.printer, useWebSocket: false});
    await restarted.start({connect: false});
    ctx.watcher = restarted;
    assert.equal((await job(ctx, a.linkId)).state, 'book_uncertain');
    assert.equal((await job(ctx, b.linkId)).print.state, 'print_uncertain');
    assert.equal((await ctx.engine.safety.getJob('sf', `link:${a.linkId}`)).state, 'book_uncertain');
    assert.equal(ctx.printer.jobs.length, 0, 'nothing is reprinted automatically');
    const approve = await ctx.phone.call(restarted, ctx.relay, 'order.approve', {linkId: a.linkId});
    assert.equal(approve.result.accepted, false, 'book_uncertain can never be re-booked from a phone');
  } finally {
    await cleanup(ctx);
  }
});

test('only one watcher per data directory', async () => {
  const ctx = await pairedShop();
  try {
    const second = new RelayWatcher({dataDir: ctx.dataDir, engine: ctx.engine, useWebSocket: false});
    await assert.rejects(second.start({connect: false}), {code: 'watch_already_running'});
  } finally {
    await cleanup(ctx);
  }
});

test('plaintext is checked by the egress guard before encryption (session canaries)', async () => {
  const ctx = await pairedShop();
  try {
    const {linkId} = await deliver(ctx, {payload: {name: 'SENTINEL_SF_LOGIN_COOKIE_123'}});
    const sent = ctx.relay.statuses.filter(s => s.linkId === linkId);
    for (const status of sent) assert.equal((await decryptStatus(ctx.phone, status)).recipient, null);
    const stored = await job(ctx, linkId);
    assert.equal(stored.statusDirty, true, 'a blocked status stays queued locally instead of leaking');
  } finally {
    await cleanup(ctx);
  }
});

test('customer payload validation enforces HK mobile numbers', () => {
  const ok = {v: 1, name: 'A', phone: '61234567', district: 'kwun_tong', address: 'B'};
  assert.equal(validateCustomerPayload(ok).phone, '61234567');
  for (const phone of ['31234567', '9123456', '+85291234567']) assert.throws(() => validateCustomerPayload({...ok, phone}));
});

test('`couriermcp pair` cleanly reports pair_removed and points to seller.couriermcp.com & agent link', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-cli-'));
  try {
    await initConfig(dir, {apiKey: 'cmcp_live_testkey', apiUrl: 'http://127.0.0.1:1'});
    for (const args of [['pair'], ['pair', '--json']]) {
      const result = await promisify(execFile)(process.execPath, [BIN, ...args, '--data-dir', dir]).then(r => ({...r, code: 0}), err => err);
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.code, 1);
      assert.match(output, /pair_removed/);
      assert.match(output, /seller\.couriermcp\.com/);
      assert.equal(/cmpph_|#pair=/.test(output), false);
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

class FakeSocket {
  static all = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = null;
    FakeSocket.all.push(this);
  }
  send(data) { this.sent.push(data); }
  close(code, reason) {
    if (this.closed) return;
    this.closed = {code, reason};
    queueMicrotask(() => this.onclose?.());
  }
  ready() { this.onmessage({data: JSON.stringify({type: 'hello.ok'})}); }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, label, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (await check()) return;
  assert.fail(`timed out waiting for ${label}`);
}

// A paired shop whose watcher runs the real start() lifecycle over a fake socket.
async function liveShop(options = {}) {
  const ctx = await pairedShop();
  await ctx.watcher.stop();
  FakeSocket.all = [];
  ctx.events = [];
  ctx.clock = Date.now();
  ctx.watcher = new RelayWatcher({
    dataDir: ctx.dataDir, engine: ctx.engine, printer: ctx.printer, WebSocketImpl: FakeSocket,
    logger: event => ctx.events.push(event), now: () => ctx.clock, ...options,
  });
  await ctx.watcher.start();
  ctx.polls = () => ctx.relay.calls.filter(c => c.path === '/v1/relay/poll' && c.body.maxOrders > 0).length;
  return ctx;
}

test('healthy WebSocket: 30-minute poll backstop, no idle /v1/relay/poll storm', async () => {
  const ctx = await liveShop({intervalMs: 20, pingMs: 10, localMaintenanceMs: 10});
  try {
    assert.equal(ctx.watcher.catchUpMs, 30 * 60 * 1000);
    const ws = FakeSocket.all[0];
    ws.ready();
    const polls = ctx.polls();
    assert.equal(polls, 1, 'only the startup poll');
    for (let i = 0; i < 20; i++) {
      await sleep(10);
      ws.onmessage({data: 'pong'});
    }
    assert.equal(ctx.polls(), polls, 'no HTTP polls while the socket is healthy');
    assert.ok(ws.sent.filter(m => m === 'ping').length >= 5, 'keepalive pings keep flowing');
    assert.equal(ws.closed, null);
  } finally {
    await cleanup(ctx);
  }
});

test('zombie WebSocket: pong timeout closes, reconnects and catches up missed orders on hello.ok', async () => {
  const ctx = await liveShop({intervalMs: 60000, pingMs: 10, pongTimeoutMs: 1000, reconnectBaseMs: 5});
  try {
    const first = FakeSocket.all[0];
    first.ready();
    await sleep(30);
    assert.equal(first.closed, null, 'fresh activity keeps the socket');

    const made = await ctx.phone.makeLink();
    const order = await customerOrder({phone: ctx.phone, ...made, publicKeyJwk: ctx.watcher.keys.publicKeyJwk});
    ctx.relay.orders.push(order);
    ctx.clock += 1001;
    await waitFor(() => first.closed, 'stale socket close');
    assert.deepEqual(first.closed, {code: 4000, reason: 'pong_timeout'});
    assert.ok(ctx.events.includes('ws_pong_timeout'));
    assert.equal(ctx.watcher.wsReady, false);

    await waitFor(() => FakeSocket.all.length === 2, 'reconnect');
    const polls = ctx.polls();
    assert.equal(await job(ctx, order.linkId), null, 'missed order not fetched yet');
    FakeSocket.all[1].ready();
    await waitFor(() => ctx.polls() === polls + 1, 'catch-up poll');
    await waitFor(async () => (await job(ctx, order.linkId))?.state === 'awaiting_confirmation', 'missed order recovered');
  } finally {
    await cleanup(ctx);
  }
});

test('WebSocket not ready or dropped: falls back to intervalMs HTTP polling', async () => {
  const ctx = await liveShop({intervalMs: 20, reconnectBaseMs: 60000});
  try {
    await waitFor(() => ctx.polls() >= 4, 'fallback polls before hello.ok');
    const ws = FakeSocket.all[0];
    ws.ready();
    await sleep(30);
    const healthy = ctx.polls();
    await sleep(100);
    assert.ok(ctx.polls() <= healthy + 1, 'polling stops once the socket is ready');
    ws.close(1006, 'gone');
    await waitFor(() => ctx.polls() >= healthy + 4, 'fallback polls after the drop');
    assert.equal(ctx.watcher.wsReady, false);
  } finally {
    await cleanup(ctx);
  }
});

test('local maintenance flushes statuses and retries blocked jobs without polling; stop() clears every timer', async () => {
  const ctx = await liveShop({pingMs: 10, localMaintenanceMs: 15});
  try {
    const ws = FakeSocket.all[0];
    ws.ready();
    const a = await deliver(ctx);
    const b = await deliver(ctx);
    await ctx.watcher.saveJob({...(await job(ctx, a.linkId)), statusDirty: true, lastStatus: 'awaiting_confirmation'});
    await ctx.watcher.saveJob({...(await job(ctx, b.linkId)), state: 'blocked_session'});
    const polls = ctx.polls();
    const acks = ctx.relay.statuses.length;

    await waitFor(async () => (await job(ctx, a.linkId)).statusDirty === false, 'dirty status flushed');
    await waitFor(async () => (await job(ctx, b.linkId)).state === 'awaiting_confirmation', 'blocked job retried');
    assert.ok(ctx.relay.statuses.length > acks);
    assert.equal(ctx.polls(), polls, 'maintenance never calls /v1/relay/poll');

    await ctx.watcher.stop();
    assert.equal(ctx.watcher.timers.size, 0);
    assert.equal(ctx.watcher.loopTimer, null);
    assert.equal(ctx.watcher.pingTimer, null);
    const calls = ctx.relay.calls.length;
    const pings = ws.sent.length;
    await sleep(60);
    assert.equal(ctx.relay.calls.length, calls, 'no work after stop()');
    assert.equal(ws.sent.length, pings, 'no pings after stop()');
    assert.equal(FakeSocket.all.length, 1, 'no reconnect after stop()');
  } finally {
    await cleanup(ctx);
  }
});

test('RID from the poll response is remembered for AAD and pairing', async () => {
  const ctx = await pairedShop();
  try {
    assert.equal(ctx.watcher.keys.rid, RID);
    assert.equal(ctx.phone.rid, RID);
    const pairPoll = ctx.relay.calls.find(c => c.path === '/v1/relay/poll');
    assert.equal(pairPoll.body.maxOrders, 0, 'pairing never leases orders away from a running watcher');
  } finally {
    await cleanup(ctx);
  }
});
