import test from 'node:test';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import * as E from '../src/core/e2ee.mjs';
import {MCP_CAP, REMOTE_TOOLS, maskName, requiredRemoteScopes} from '../src/core/remote-mcp.mjs';
import {RelayWatcher} from '../src/core/watch.mjs';
import {FakeRelay, RID, RecordingPrinter, makeShop} from './relay-fakes.mjs';

const AGENT = 'AgentAgent1';
const OTHER = 'OtherAgent2';
const ALL = ['mcp:read', 'mcp:draft', 'mcp:commit', 'mcp:print', 'mcp:links'];

async function remoteShop({relay = new FakeRelay(), config, printer = new RecordingPrinter(), WebSocketImpl} = {}) {
  const shop = await makeShop({relay, config});
  const watcher = new RelayWatcher({dataDir: shop.dataDir, engine: shop.engine, printer, useWebSocket: Boolean(WebSocketImpl), WebSocketImpl});
  await watcher.start({connect: false});
  return {...shop, watcher, printer};
}

async function cleanup(ctx) {
  await ctx.watcher?.stop();
  await rm(ctx.dataDir, {recursive: true, force: true});
}

const frame = (name, args = {}, {agentId = AGENT, scopes = ALL, callId = E.randomId22()} = {}) => ({
  v: 1, type: 'mcp_call', callId, agentId, scopes, deadlineAt: Date.now() + 25000, serverTime: Date.now(), call: {name, arguments: args},
});

async function call(ctx, name, args, options) {
  const f = frame(name, args, options);
  await ctx.watcher.handleWork({mcpCalls: [f]});
  return ctx.relay.mcpReplies.get(f.callId);
}

const DRAFT_ARGS = {
  carrier: 'sf', weightKg: 1, cargoName: '咖啡濾杯',
  recipient: {name: '陳大文', phone: '91234567', address: '觀塘道 1 號 10 樓 A 室', district: 'kwun_tong'},
};

test('tool table and scopes: commit with print needs mcp:print too; names are masked', () => {
  assert.equal(MCP_CAP, 'mcp.v1');
  assert.equal(Object.keys(REMOTE_TOOLS).length, 24);
  assert.deepEqual(requiredRemoteScopes('couriermcp_shipment_commit', {print: true}), ['mcp:commit', 'mcp:print']);
  assert.deepEqual(requiredRemoteScopes('couriermcp_shipment_commit', {}), ['mcp:commit']);
  assert.equal(requiredRemoteScopes('couriermcp_login_start'), null);
  assert.equal(maskName('陳大文'), '陳**');
  assert.equal(maskName('Chan Tai Man'), 'C***');
  assert.equal(maskName(''), null);
});

test('poll advertises caps:[mcp.v1]; HTTP-delivered calls reply via /v1/relay/mcp-reply; callIds are single-use', async () => {
  const ctx = await remoteShop();
  try {
    await ctx.watcher.pollOnce();
    const poll = ctx.relay.calls.find(c => c.path === '/v1/relay/poll');
    assert.deepEqual(poll.body.caps, ['mcp.v1', 'sf.pickup.v1']);

    const f = frame('couriermcp_status');
    ctx.relay.mcpCalls.push(f);
    await ctx.watcher.pollOnce();
    const reply = ctx.relay.mcpReplies.get(f.callId);
    assert.equal(reply.isError, false);
    assert.equal(reply.structuredContent.shopName, '阿May咖啡');
    const post = ctx.relay.calls.find(c => c.path === '/v1/relay/mcp-reply');
    assert.equal(post.body.pcInstanceId, ctx.watcher.keys.pcInstanceId);

    ctx.relay.mcpReplies.clear();
    await ctx.watcher.handleWork({mcpCalls: [f]});
    assert.equal(ctx.relay.mcpReplies.size, 0, 'replayed callId is ignored');

    await ctx.watcher.handleWork({mcpCalls: [{...frame('couriermcp_status'), callId: 'bad'}]});
    assert.equal(ctx.relay.mcpReplies.size, 0);
  } finally {
    await cleanup(ctx);
  }
});

test('allowlist and scopes are enforced on the PC', async () => {
  const ctx = await remoteShop();
  try {
    const unknown = await call(ctx, 'couriermcp_login_start');
    assert.equal(unknown.structuredContent.code, 'unknown_tool');
    const scoped = await call(ctx, 'couriermcp_shipment_draft', DRAFT_ARGS, {scopes: ['mcp:read']});
    assert.equal(scoped.structuredContent.code, 'insufficient_scope');
    const noAgent = await call(ctx, 'couriermcp_status', {}, {agentId: 'x'});
    assert.equal(noAgent.structuredContent.code, 'validation_error');
  } finally {
    await cleanup(ctx);
  }
});

test('remote drafts ignore sender and monthlyAccount; commit is agent-bound, replay-safe and never auto', async () => {
  const ctx = await remoteShop({config: {sender: {name: '阿May', phone: '61234567', address: '旺角'}, sf: {monthlyAccount: '8520000000'}}});
  try {
    const draft = await call(ctx, 'couriermcp_shipment_draft', {...DRAFT_ARGS, sender: {name: 'Mallory', phone: '99999999'}, monthlyAccount: '1111111111'});
    assert.equal(draft.isError, false, JSON.stringify(draft));
    const prepare = ctx.relay.calls.find(c => c.path === '/v1/sf/door/prepare');
    assert.equal(prepare.body.shipment.sender.name, '阿May');
    assert.equal(prepare.body.shipment.monthlyAccount, '8520000000');
    const {draftId} = draft.structuredContent;

    const stolen = await call(ctx, 'couriermcp_shipment_commit', {draftId}, {agentId: OTHER});
    assert.equal(stolen.structuredContent.code, 'remote_commit_forbidden');

    const local = await ctx.engine.draftShipment({...DRAFT_ARGS}, {source: 'api'});
    const notRemote = await call(ctx, 'couriermcp_shipment_commit', {draftId: local.draftId});
    assert.equal(notRemote.structuredContent.code, 'remote_commit_forbidden');

    const first = await call(ctx, 'couriermcp_shipment_commit', {draftId});
    assert.equal(first.isError, false, JSON.stringify(first));
    assert.deepEqual([first.structuredContent.waybillNo, first.structuredContent.replayed], ['SF1688000001', false]);

    const again = await call(ctx, 'couriermcp_shipment_commit', {draftId});
    assert.deepEqual([again.structuredContent.waybillNo, again.structuredContent.replayed], ['SF1688000001', true]);
    assert.equal(ctx.relay.calls.filter(c => c.path === '/v1/sf/door/commit').length, 1, 'carrier booked exactly once');

    const usage = await ctx.engine.safety.readCounter('remote_mcp');
    assert.equal(usage.parcels, 1);
    assert.equal((await ctx.engine.safety.readCounter("auto")).parcels, 0, 'auto counter untouched');

    const recent = await call(ctx, 'couriermcp_orders_recent', {});
    const text = JSON.stringify(recent);
    assert.ok(text.includes('陳**'));
    assert.equal(text.includes('陳大文'), false);
    assert.equal(text.includes('91234567'), false);
    assert.equal(text.includes('觀塘道'), false);
  } finally {
    await cleanup(ctx);
  }
});

test('concurrent commits of one draft collapse to a single booking', async () => {
  const ctx = await remoteShop();
  try {
    const {structuredContent: {draftId}} = await call(ctx, 'couriermcp_shipment_draft', DRAFT_ARGS);
    const frames = [frame('couriermcp_shipment_commit', {draftId}), frame('couriermcp_shipment_commit', {draftId})];
    await ctx.watcher.handleWork({mcpCalls: frames});
    const replies = frames.map(f => ctx.relay.mcpReplies.get(f.callId).structuredContent);
    assert.deepEqual(replies.map(r => r.waybillNo), ['SF1688000001', 'SF1688000001']);
    assert.deepEqual(replies.map(r => r.replayed).sort(), [false, true]);
    assert.equal(ctx.relay.calls.filter(c => c.path === '/v1/sf/door/commit').length, 1);
  } finally {
    await cleanup(ctx);
  }
});

test('remoteLimits cap AI bookings per day', async () => {
  const ctx = await remoteShop({config: {remoteLimits: {maxDailyParcels: 1, maxDailyHkd: 1500}}});
  try {
    const a = await call(ctx, 'couriermcp_shipment_draft', DRAFT_ARGS);
    const b = await call(ctx, 'couriermcp_shipment_draft', DRAFT_ARGS);
    assert.equal((await call(ctx, 'couriermcp_shipment_commit', {draftId: a.structuredContent.draftId})).isError, false);
    const over = await call(ctx, 'couriermcp_shipment_commit', {draftId: b.structuredContent.draftId});
    assert.equal(over.structuredContent.code, 'remote_limit_exceeded');
    assert.equal(ctx.relay.calls.filter(c => c.path === '/v1/sf/door/commit').length, 1);
  } finally {
    await cleanup(ctx);
  }
});

test('a commit failing before the carrier releases the remote counter', async () => {
  const ctx = await remoteShop({relay: new FakeRelay({commitError: {code: 'rate_limited', message: 'slow down'}})});
  try {
    const {structuredContent: {draftId}} = await call(ctx, 'couriermcp_shipment_draft', DRAFT_ARGS);
    const failed = await call(ctx, 'couriermcp_shipment_commit', {draftId});
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent.outcomeUnknown, false);
    const usage = await ctx.engine.safety.readCounter('remote_mcp');
    assert.equal(usage.parcels, 0);
  } finally {
    await cleanup(ctx);
  }
});

test('commit with print:true returns at once with print queued, then prints asynchronously', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const printer = new RecordingPrinter();
  printer.print = async job => { await gate; printer.jobs.push(job); };
  const ctx = await remoteShop({printer});
  try {
    const {structuredContent: {draftId}} = await call(ctx, 'couriermcp_shipment_draft', DRAFT_ARGS);
    const noPrintScope = await call(ctx, 'couriermcp_shipment_commit', {draftId, print: true}, {scopes: ['mcp:read', 'mcp:draft', 'mcp:commit']});
    assert.equal(noPrintScope.structuredContent.code, 'insufficient_scope');

    const booked = await call(ctx, 'couriermcp_shipment_commit', {draftId, print: true});
    assert.equal(booked.structuredContent.print.state, 'queued');
    assert.equal(printer.jobs.length, 0);
    release();
    await ctx.watcher.chain;
    assert.equal(printer.jobs.length, 1);
    assert.equal(printer.jobs[0].waybillNo, 'SF1688000001');
    assert.equal(printer.jobs[0].appointmentNo, 'APPT0001');

    const status = await call(ctx, 'couriermcp_shipment_print', {draftId});
    assert.equal(status.structuredContent.print.state, 'printed');
    const byWaybill = await call(ctx, 'couriermcp_shipment_print', {waybillNo: 'sf1688000001'});
    assert.equal(byWaybill.structuredContent.code, 'invalid_waybill');
  } finally {
    await cleanup(ctx);
  }
});

test('printer outcomes map to not_printed / print_uncertain', async () => {
  const ctx = await remoteShop();
  try {
    ctx.printer.print = async () => ({printed: false, reason: 'portal_login_required'});
    assert.deepEqual((await ctx.watcher.printWaybill({carrier: 'jd'})).state, 'not_printed');
    ctx.printer.print = async () => ({printed: false, reason: 'truncated_ack_required'});
    assert.equal((await ctx.watcher.printWaybill({carrier: 'sf'})).reason, 'truncated_ack_required');
    ctx.printer.print = async () => { throw Object.assign(new Error('x'), {code: 'print_job_required'}); };
    assert.equal((await ctx.watcher.printWaybill({carrier: 'sf'})).state, 'print_uncertain');
    ctx.printer.print = async () => { throw Object.assign(new Error('x'), {code: 'sf_login_required'}); };
    assert.equal((await ctx.watcher.printWaybill({carrier: 'sf'})).reason, 'sf_login_required');
    ctx.printer.print = async () => { throw Object.assign(new Error('x'), {code: 'print_uncertain'}); };
    assert.equal((await ctx.watcher.printWaybill({carrier: 'sf'})).state, 'print_uncertain');
    ctx.printer.print = async () => { throw Object.assign(new Error('x'), {code: 'already_printed'}); };
    assert.equal((await ctx.watcher.printWaybill({carrier: 'sf'})).state, 'printed');
  } finally {
    await cleanup(ctx);
  }
});

test('startup recovery marks interrupted remote commits book_uncertain and blocks a re-book', async () => {
  const ctx = await remoteShop();
  try {
    const {structuredContent: {draftId}} = await call(ctx, 'couriermcp_shipment_draft', DRAFT_ARGS);
    await ctx.watcher.remote.updateState(s => { s.commits[draftId] = {agentId: AGENT, carrier: 'sf', state: 'in_progress', print: {state: 'printing'}, at: Date.now()}; });
    await ctx.watcher.remote.recover();
    const state = await ctx.watcher.remote.readState();
    assert.equal(state.commits[draftId].state, 'book_uncertain');
    assert.equal(state.commits[draftId].print.state, 'print_uncertain');
    const retry = await call(ctx, 'couriermcp_shipment_commit', {draftId});
    assert.equal(retry.structuredContent.code, 'book_uncertain');
    assert.equal(ctx.relay.calls.filter(c => c.path === '/v1/sf/door/commit').length, 0);
  } finally {
    await cleanup(ctx);
  }
});

test('results carrying a carrier session value are replaced with a sanitized egress_blocked reply', async () => {
  const ctx = await remoteShop();
  try {
    const listed = await call(ctx, 'couriermcp_products_list');
    const leak = await call(ctx, 'couriermcp_products_save', {baseRev: listed.structuredContent.rev, items: [{name: 'SENTINEL_SF_LOGIN_COOKIE_123', weightGrams: 100}]});
    assert.equal(leak.isError, true);
    assert.equal(leak.structuredContent.code, 'egress_blocked');
    assert.equal(JSON.stringify(leak).includes('SENTINEL_SF_LOGIN_COOKIE_123'), false);
    const posted = JSON.stringify(ctx.relay.calls.filter(c => c.path === '/v1/relay/mcp-reply'));
    assert.equal(posted.includes('SENTINEL_SF_LOGIN_COOKIE_123'), false);
  } finally {
    await cleanup(ctx);
  }
});

test('create_order_link mints a PC-signed single-use link and never asks for auto print', async () => {
  const ctx = await remoteShop();
  try {
    const res = await call(ctx, 'couriermcp_create_order_link', {carrier: 'sf', payMethod: 'receiver', items: [{name: '手沖咖啡濾杯禮盒', qty: 1}], expiresInHours: 48, autoPrintRequested: true});
    assert.equal(res.isError, false, JSON.stringify(res));
    const match = res.structuredContent.url.match(/^https:\/\/couriermcp\.com\/order\.html#t=([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})$/);
    assert.ok(match, res.structuredContent.url);
    assert.equal(match[1], RID);
    const created = ctx.relay.linkCreates[0];
    assert.equal(created.createdBy, 'pc');
    assert.equal(created.link.linkId, await E.computeLinkId(match[2]));
    assert.equal(created.link.autoPrintRequested, false);
    assert.equal(created.link.kid, ctx.watcher.keys.kid);
    assert.ok(created.link.expiresAt - Date.now() <= 48 * 3600000);
    assert.equal(JSON.stringify(created).includes(match[2]), false, 'the link secret is not sent with the create request');

    const bad = await call(ctx, 'couriermcp_create_order_link', {items: [{name: 'x'}], expiresInHours: 100});
    assert.equal(bad.structuredContent.code, 'validation_error');
    const noScope = await call(ctx, 'couriermcp_create_order_link', {items: [{name: 'x'}]}, {scopes: ['mcp:read']});
    assert.equal(noScope.structuredContent.code, 'insufficient_scope');
  } finally {
    await cleanup(ctx);
  }
});

class FakeSocket {
  static last = null;
  constructor(url) {
    this.url = url;
    this.sent = [];
    FakeSocket.last = this;
  }
  send(data) { this.sent.push(typeof data === 'string' && data !== 'ping' ? JSON.parse(data) : data); }
  close() {}
}

test('WebSocket mcp_call: mcp_ack is sent synchronously, the reply follows on the socket', async () => {
  const ctx = await remoteShop({WebSocketImpl: FakeSocket});
  try {
    await ctx.watcher.ensureRid();
    await ctx.watcher.connectSocket();
    const ws = FakeSocket.last;
    await ws.onopen();
    assert.equal(ws.sent[0].type, 'hello');
    assert.deepEqual(ws.sent[0].caps, ['mcp.v1', 'sf.pickup.v1']);
    ws.onmessage({data: JSON.stringify({type: 'hello.ok'})});

    const f = frame('couriermcp_status');
    ws.onmessage({data: JSON.stringify(f)});
    assert.deepEqual(ws.sent.at(-1), {v: 1, type: 'mcp_ack', callId: f.callId}, 'ack before any async work');
    for (let i = 0; i < 50 && !ws.sent.some(m => m.type === 'mcp_reply'); i++) await new Promise(r => setTimeout(r, 10));
    const reply = ws.sent.find(m => m.type === 'mcp_reply');
    assert.equal(reply.callId, f.callId);
    assert.equal(reply.result.structuredContent.shopName, '阿May咖啡');
    assert.equal(ctx.relay.mcpReplies.size, 0, 'no HTTP fallback while the socket is open');
  } finally {
    await cleanup(ctx);
  }
});
