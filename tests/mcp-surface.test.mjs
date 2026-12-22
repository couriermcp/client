import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MCP_PROMPTS, MCP_RESOURCES, MCP_TOOLS, handleMcpJsonRpc} from '../src/adapters/mcp/protocol.mjs';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import * as E from '../src/core/e2ee.mjs';
import {LOCAL_ONLY_TOOLS, REMOTE_PREVIEW_IMAGE_MAX, REMOTE_TOOLS} from '../src/core/remote-mcp.mjs';
import {RelayWatcher} from '../src/core/watch.mjs';
import {issuePrintPreviewId} from '../src/print/paper-guard.mjs';
import {missingDeps, probeDeps, setupEnsureDeps} from '../src/setup/ensure-deps.mjs';
import {runDoctor} from '../src/setup/doctor.mjs';
import {FakeRelay, makeShop} from './relay-fakes.mjs';

const PHASE_B_LOCAL = [
  'couriermcp_doctor', 'couriermcp_setup_ensure_deps', 'couriermcp_config_set', 'couriermcp_auth_status', 'couriermcp_auth_renew',
  'couriermcp_auth_login', 'couriermcp_action_poll', 'couriermcp_action_cancel', 'couriermcp_shipment_list', 'couriermcp_label_preview',
  'couriermcp_label_print', 'couriermcp_batch_add', 'couriermcp_batch_remove', 'couriermcp_batch_review', 'couriermcp_batch_commit',
];

let rpcId = 0;
const rpc = (engine, method, params) => handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: ++rpcId, method, params});
const callTool = async (engine, name, args = {}) => (await rpc(engine, 'tools/call', {name, arguments: args})).result;

async function localShop(config = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-mcp-'));
  const relay = new FakeRelay();
  const engine = new CourierEngine({
    dataDir, workerFetchImpl: relay.fetch, fetchImpl: async () => new Response('{}'),
    config: {...createDefaultConfig(), apiUrl: 'http://127.0.0.1:8787', apiKey: 'cmcp_live_testkey', sender: {name: '阿May', phone: '61234567', address: '旺角', district: 'yau_tsim_mong'}, sf: {monthlyAccount: '8520001234'}, ...config},
  });
  return {dataDir, engine, relay};
}

// --- local MCP surface ---

test('local MCP: all Phase B tools, 5 resources and 4 prompts are advertised', async () => {
  const ctx = await localShop();
  try {
    const init = await rpc(ctx.engine, 'initialize', {});
    assert.ok(init.result.capabilities.resources);
    assert.ok(init.result.capabilities.prompts);
    const names = (await rpc(ctx.engine, 'tools/list')).result.tools.map(tool => tool.name);
    for (const name of PHASE_B_LOCAL) assert.ok(names.includes(name), name);
    assert.equal(new Set(names).size, names.length);
    assert.equal(MCP_TOOLS.length, 25);
    assert.ok(names.includes('couriermcp_sf_search_points'));
    assert.deepEqual((await rpc(ctx.engine, 'resources/list')).result.resources.map(row => row.uri), [
      'couriermcp://status', 'couriermcp://config', 'couriermcp://schema/sf', 'couriermcp://schema/jd', 'couriermcp://batch/queue',
    ]);
    assert.deepEqual((await rpc(ctx.engine, 'prompts/list')).result.prompts.map(row => row.name), ['courier-setup', 'ship-parcel', 'batch-ship', 'troubleshoot-session']);
    assert.equal(MCP_RESOURCES.length, 5);
    assert.equal(MCP_PROMPTS.length, 4);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('resources/read: config is masked, schemas are per carrier, queue and status are JSON', async () => {
  const ctx = await localShop();
  try {
    const read = async uri => JSON.parse((await rpc(ctx.engine, 'resources/read', {uri})).result.contents[0].text);
    const config = await read('couriermcp://config');
    assert.equal(config.sf.monthlyAccount, '******1234');
    assert.equal(config.sender.phone, '****4567');
    assert.equal(JSON.stringify(config).includes('cmcp_live_testkey'), false, 'API key never in the resource');
    assert.deepEqual((await read('couriermcp://schema/sf')).draft.properties.payMethod.enum, ['sender', 'receiver', 'monthly']);
    assert.ok((await read('couriermcp://schema/jd')).draft.properties.payMethod.enum.includes('cash'));
    assert.deepEqual((await read('couriermcp://batch/queue')).items, []);
    assert.ok((await read('couriermcp://status')).channels);
    const missing = await rpc(ctx.engine, 'resources/read', {uri: 'couriermcp://secrets'});
    assert.equal(missing.error.code, -32002);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('prompts/get renders workflow text that never asks for passwords in chat', async () => {
  const ctx = await localShop();
  try {
    for (const prompt of MCP_PROMPTS) {
      const out = await rpc(ctx.engine, 'prompts/get', {name: prompt.name, arguments: {carrier: 'sf', printMode: 'preview', channel: 'sf.app'}});
      const text = out.result.messages[0].content.text;
      assert.ok(text.includes('couriermcp_'), prompt.name);
    }
    assert.match((await rpc(ctx.engine, 'prompts/get', {name: 'courier-setup'})).result.messages[0].content.text, /Never ask me for passwords/);
    assert.equal((await rpc(ctx.engine, 'prompts/get', {name: 'nope'})).error.code, -32602);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('config_set: approvalMode is read-only, allowlisted fields save, others are refused', async () => {
  const ctx = await localShop();
  try {
    const locked = await callTool(ctx.engine, 'couriermcp_config_set', {approvalMode: 'auto'});
    assert.equal(locked.isError, true);
    assert.equal(locked.structuredContent.code, 'approval_mode_read_only');
    assert.equal((await ctx.engine.getConfig()).approvalMode, createDefaultConfig().approvalMode);

    const ok = await callTool(ctx.engine, 'couriermcp_config_set', {shopName: '新店', sender: {name: '阿May 2'}, printer: {name: 'Brother'}});
    assert.equal(ok.structuredContent.state, 'config_saved');
    const saved = await ctx.engine.getConfig();
    assert.deepEqual([saved.shopName, saved.sender.name, saved.sender.phone, saved.printer.name], ['新店', '阿May 2', '61234567', 'Brother']);

    for (const patch of [{apiKey: 'x'}, {remoteLimits: {maxDailyParcels: 999}}, {sender: {evil: 'x'}}, {apiUrl: 'https://evil.example'}]) {
      const refused = await callTool(ctx.engine, 'couriermcp_config_set', patch);
      assert.equal(refused.structuredContent.code, 'config_key_read_only', JSON.stringify(patch));
    }
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('local tools route to the engine: batch, auth, shipments, labels, doctor and deps', async () => {
  const ctx = await localShop();
  const seen = [];
  Object.assign(ctx.engine, {
    doctor: async () => { seen.push('doctor'); return {checks: {}}; },
    setupEnsureDeps: async () => { seen.push('deps'); return {state: 'deps_ready'}; },
    labelPreview: async args => { seen.push(['preview', args.waybillNo]); return {printPreviewId: 'pp1.x', sheet: '/private/sheet.png'}; },
    labelPrint: async args => { seen.push(['print', args.printPreviewId]); return {printed: true}; },
  });
  try {
    const added = await callTool(ctx.engine, 'couriermcp_batch_add', {carrier: 'sf', payMethod: 'sender', recipient: {name: '陳大文', phone: '91234567', address: '觀塘道 1 號'}});
    assert.equal(added.structuredContent.state, 'batch_item_added');
    const review = await callTool(ctx.engine, 'couriermcp_batch_review', {printMode: 'none'});
    assert.equal(review.structuredContent.itemCount, 1);
    const committed = await callTool(ctx.engine, 'couriermcp_batch_commit', {batchReviewId: review.structuredContent.batchReviewId});
    assert.equal(committed.structuredContent.bookedCount, 1);
    const removeBooked = await callTool(ctx.engine, 'couriermcp_batch_remove', {itemId: added.structuredContent.itemId});
    assert.equal(removeBooked.structuredContent.code, 'batch_item_protected');

    assert.equal((await callTool(ctx.engine, 'couriermcp_auth_status')).structuredContent.channels['sf.app'].session_expires_at, 'unrecorded');
    const renew = await callTool(ctx.engine, 'couriermcp_auth_renew', {channel: 'sf.website'});
    assert.deepEqual([renew.isError, renew.structuredContent.code, renew.structuredContent.requiredChannel], [true, 'sf_app_login_required', 'sf.app']);
    const poll = await callTool(ctx.engine, 'couriermcp_action_poll', {actionId: 'act_none'});
    assert.equal(poll.structuredContent.code, 'action_not_found');

    const preview = await callTool(ctx.engine, 'couriermcp_label_preview', {carrier: 'sf', waybillNo: 'SF1688000001'});
    assert.equal(preview.structuredContent.sheetFile, '/private/sheet.png', 'local MCP may show the local path');
    await callTool(ctx.engine, 'couriermcp_label_print', {printPreviewId: 'pp1.x'});
    await callTool(ctx.engine, 'couriermcp_doctor');
    await callTool(ctx.engine, 'couriermcp_setup_ensure_deps');
    assert.deepEqual(seen, [['preview', 'SF1688000001'], ['print', 'pp1.x'], 'doctor', 'deps']);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('shipment_list reads local jobs newest first with print state', async () => {
  const ctx = await localShop();
  try {
    await ctx.engine.safety.saveJob('sf', 'ORD-1', {state: 'created', waybillNo: 'SF1688000001'});
    await ctx.engine.safety.saveJob('jd', 'ORD-2', {state: 'book_uncertain'});
    const all = await ctx.engine.listShipments();
    assert.equal(all.total, 2);
    assert.deepEqual((await ctx.engine.listShipments({carrier: 'jd'})).shipments.map(row => row.state), ['book_uncertain']);
    assert.equal((await ctx.engine.listShipments({state: 'created'})).shipments[0].waybillNo, 'SF1688000001');
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

// --- setup ---

function scriptedRunner(present) {
  const calls = [];
  const runner = async (cmd, args, options = {}) => {
    calls.push({cmd, args, env: options.env || null});
    const line = [cmd, ...args].join(' ');
    if (line === 'python3 --version') return {ok: present.has('python3'), stdout: 'Python 3.12.1'};
    const mod = /^python3 -c import (\w+)$/.exec(line);
    if (mod) return {ok: present.has(mod[1])};
    if (/pip install/.test(line)) {
      for (const pkg of args.slice(args.indexOf('--user') + 1).filter(arg => !arg.startsWith('--'))) present.add({Pillow: 'PIL', pypdf: 'pypdf', pypdfium2: 'pypdfium2'}[pkg]);
      return {ok: true};
    }
    if (line === 'pdftoppm -v') return {ok: present.has('pdftoppm')};
    if (line === 'sips --help') return {ok: present.has('sips')};
    if (line === 'cloudflared --version') return {ok: present.has('cloudflared'), stdout: 'cloudflared version 2026.1.0'};
    if (/brew install/.test(line)) {
      present.add(args.at(-1) === 'google-chrome' ? 'chrome' : args.at(-1));
      return {ok: true};
    }
    return {ok: false};
  };
  return {runner, calls};
}

test('probeDeps picks the first working rasterizer: pypdfium2 -> pdftoppm -> sips', async () => {
  const exists = () => true;
  const base = ['python3', 'PIL', 'pypdf'];
  const probe = async extra => (await probeDeps({runner: scriptedRunner(new Set([...base, ...extra])).runner, platform: 'darwin', chromePath: '/Applications/Chrome', exists})).rasterizer.engine;
  assert.equal(await probe(['pypdfium2', 'pdftoppm', 'sips']), 'pypdfium2');
  assert.equal(await probe(['pdftoppm', 'sips']), 'pdftoppm');
  assert.equal(await probe(['sips']), 'sips');
  assert.equal(await probe([]), null);
});

test('setupEnsureDeps installs only what is missing, never upgrades, never adds printers', async () => {
  const present = new Set(['python3', 'PIL', 'cloudflared']);
  const {runner, calls} = scriptedRunner(present);
  let chromeThere = false;
  const out = await setupEnsureDeps({
    runner, platform: 'darwin', brewPath: () => '/opt/homebrew/bin/brew', detectPrinter: async () => null,
    probe: options => probeDeps({...options, chromePath: '/Applications/Chrome', exists: () => chromeThere || present.has('chrome')}),
  });
  const commands = calls.map(call => [call.cmd, ...call.args].join(' '));
  assert.ok(commands.includes('python3 -m pip install --user pypdf pypdfium2'), commands.join('\n'));
  assert.ok(commands.includes('/opt/homebrew/bin/brew install --cask google-chrome'));
  assert.equal(commands.some(cmd => /Pillow|cloudflared$|--upgrade|\bupgrade\b|-U\b/.test(cmd) && /install/.test(cmd)), false, 'present deps untouched, no upgrades');
  assert.equal(commands.some(cmd => /lpadmin|Add-Printer|printer/i.test(cmd)), false, 'never creates printers');
  const brew = calls.find(call => call.cmd.endsWith('brew'));
  assert.equal(brew.env.HOMEBREW_NO_INSTALL_UPGRADE, '1');
  assert.deepEqual(out.installed.sort(), ['chrome', 'pypdf', 'rasterizer']);
  assert.equal(out.state, 'deps_with_blockers');
  assert.deepEqual(out.blockers.map(row => row.id), ['default_printer']);

  const again = await setupEnsureDeps({runner, platform: 'darwin', brewPath: () => '/opt/homebrew/bin/brew', probe: options => probeDeps({...options, chromePath: '/c', exists: () => true})});
  assert.equal(again.state, 'deps_ready');
  assert.deepEqual(again.attempts, [], 'nothing to do on a ready machine');
});

test('setupEnsureDeps on Linux reports blockers instead of guessing a package manager', async () => {
  const {runner, calls} = scriptedRunner(new Set(['python3', 'PIL', 'pypdf', 'pypdfium2']));
  const out = await setupEnsureDeps({runner, platform: 'linux', probe: options => probeDeps({...options, chromePath: null, exists: () => false})});
  assert.deepEqual(out.blockers.map(row => row.id).sort(), ['chrome', 'cloudflared']);
  assert.equal(calls.some(call => /install/.test(call.args.join(' '))), false);
  assert.deepEqual(missingDeps({a: {ok: true}, b: {ok: false}}), ['b']);
});

test('doctor reports rasterizer, pypdf, cloudflared and all 5 channels', async () => {
  const ctx = await localShop();
  try {
    const {runner} = scriptedRunner(new Set(['python3', 'PIL', 'pypdf', 'pdftoppm']));
    const report = await runDoctor({engine: ctx.engine, runner, platform: 'linux', detectPrinter: async () => 'Brother', probe: options => probeDeps({...options, chromePath: null, exists: () => false})});
    assert.deepEqual([report.checks.rasterizer.ok, report.checks.rasterizer.engine], [true, 'pdftoppm']);
    assert.equal(report.checks.pypdf.ok, true);
    assert.equal(report.checks.cloudflared.ok, false);
    assert.equal(report.checks.cloudflared.optional, true);
    assert.equal(report.checks.defaultPrinter.name, 'Brother');
    assert.deepEqual(Object.keys(report.channels), ['sf.app', 'sf.website', 'jd.app', 'jd.web_send', 'jd.portal']);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

// --- remote parity ---

const AGENT = 'AgentAgent1';
const OTHER = 'OtherAgent2';
const ALL = ['mcp:read', 'mcp:draft', 'mcp:commit', 'mcp:print', 'mcp:links'];
const DRAFT = {carrier: 'sf', weightKg: 1, cargoName: '咖啡濾杯', recipient: {name: '陳大文', phone: '91234567', address: '觀塘道 1 號', district: 'kwun_tong'}};

class SheetPrinter {
  constructor(dataDir, {bytes = 2048} = {}) {
    this.dataDir = dataDir;
    this.bytes = bytes;
    this.printed = [];
  }
  async ready() { return true; }
  async print(job) { this.printed.push(job.waybillNo); }
  async labelPreview(job) {
    const sheet = join(this.dataDir, `${job.waybillNo}-half-page.png`);
    const png = Buffer.alloc(this.bytes, 7);
    await writeFile(sheet, png);
    const fields = {waybillNo: job.waybillNo, carrier: job.carrier, sheetSha256: createHash('sha256').update(png).digest('hex'), textFit: 'truncated', textPt: 9, textLinesOmitted: 2};
    const {printPreviewId} = await issuePrintPreviewId(this.dataDir, fields);
    return {state: 'label_preview', printPreviewId, sheet, ...fields};
  }
  async labelPrint({printPreviewId}) { this.printed.push(printPreviewId); return {printed: true}; }
}

async function remoteShop({bytes, config} = {}) {
  const shop = await makeShop({relay: new FakeRelay(), config});
  const printer = new SheetPrinter(shop.dataDir, {bytes});
  const watcher = new RelayWatcher({dataDir: shop.dataDir, engine: shop.engine, printer, useWebSocket: false});
  await watcher.start({connect: false});
  return {...shop, watcher, printer};
}

async function remote(ctx, name, args = {}, {agentId = AGENT, scopes = ALL} = {}) {
  const callId = E.randomId22();
  await ctx.watcher.handleWork({mcpCalls: [{v: 1, type: 'mcp_call', callId, agentId, scopes, deadlineAt: Date.now() + 25000, serverTime: Date.now(), call: {name, arguments: args}}]});
  return ctx.relay.mcpReplies.get(callId);
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

test('remote parity: Phase B tools are allowlisted; setup/config/login stay local-only', async () => {
  for (const name of ['couriermcp_shipment_list', 'couriermcp_auth_status', 'couriermcp_label_preview', 'couriermcp_label_print', 'couriermcp_batch_add', 'couriermcp_batch_remove', 'couriermcp_batch_review', 'couriermcp_batch_commit']) {
    assert.ok(REMOTE_TOOLS[name], name);
  }
  const ctx = await remoteShop();
  try {
    for (const name of LOCAL_ONLY_TOOLS) {
      assert.equal(REMOTE_TOOLS[name], undefined, name);
      assert.equal((await remote(ctx, name, {channel: 'sf.app', approvalMode: 'auto'})).structuredContent.code, 'unknown_tool', name);
    }
    assert.equal((await ctx.engine.getConfig()).approvalMode, createDefaultConfig().approvalMode);
  } finally {
    await ctx.watcher.stop();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('remote auth_status returns only booleans and expiry; shipment_list only this connection', async () => {
  const ctx = await remoteShop();
  try {
    const status = (await remote(ctx, 'couriermcp_auth_status')).structuredContent;
    assert.deepEqual(Object.keys(status.channels), ['sf.app', 'sf.website', 'jd.app', 'jd.web_send', 'jd.portal']);
    for (const view of Object.values(status.channels)) assert.deepEqual(Object.keys(view).sort(), ['active', 'session_expires_at']);
    assert.equal(JSON.stringify(status).includes('SENTINEL_SF_LOGIN_COOKIE_123'), false);

    const draft = await remote(ctx, 'couriermcp_shipment_draft', DRAFT);
    await remote(ctx, 'couriermcp_shipment_commit', {draftId: draft.structuredContent.draftId});
    const mine = (await remote(ctx, 'couriermcp_shipment_list')).structuredContent;
    assert.equal(mine.shipments[0].waybillNo, 'SF1688000001');
    assert.equal(mine.shipments[0].recipient.name, '陳**');
    assert.equal((await remote(ctx, 'couriermcp_shipment_list', {}, {agentId: OTHER})).structuredContent.total, 0);
    assert.equal((await remote(ctx, 'couriermcp_shipment_list', {}, {scopes: ['mcp:draft']})).structuredContent.code, 'insufficient_scope');
  } finally {
    await ctx.watcher.stop();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('remote label_preview redacts the local path, caps the PNG, and label_print is owner-bound and ack-gated', async () => {
  const ctx = await remoteShop();
  try {
    const draft = await remote(ctx, 'couriermcp_shipment_draft', DRAFT);
    await remote(ctx, 'couriermcp_shipment_commit', {draftId: draft.structuredContent.draftId});
    const preview = await remote(ctx, 'couriermcp_label_preview', {carrier: 'sf', waybillNo: 'SF1688000001'});
    assert.equal(preview.isError, false, JSON.stringify(preview));
    const text = JSON.stringify(preview);
    assert.equal(text.includes(ctx.dataDir), false, 'no local path');
    assert.equal('sheet' in preview.structuredContent, false);
    assert.equal(preview.content.find(row => row.type === 'image').mimeType, 'image/png');
    const {printPreviewId} = preview.structuredContent;

    assert.equal((await remote(ctx, 'couriermcp_label_preview', {carrier: 'sf', waybillNo: 'SF1688000001'}, {agentId: OTHER})).structuredContent.code, 'not_found');
    assert.equal((await remote(ctx, 'couriermcp_label_print', {printPreviewId}, {agentId: OTHER})).structuredContent.code, 'not_found');
    assert.equal((await remote(ctx, 'couriermcp_label_print', {printPreviewId}, {scopes: ['mcp:read']})).structuredContent.code, 'insufficient_scope');
    const noAck = await remote(ctx, 'couriermcp_label_print', {printPreviewId});
    assert.deepEqual([noAck.structuredContent.code, noAck.structuredContent.textLinesOmitted], ['truncated_ack_required', 2]);
    const queued = await remote(ctx, 'couriermcp_label_print', {printPreviewId, acknowledgeTruncatedLines: 2});
    assert.deepEqual(queued.structuredContent.print, {state: 'queued'});
    await settle();
    assert.deepEqual(ctx.printer.printed, [printPreviewId]);
  } finally {
    await ctx.watcher.stop();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('remote label_preview never returns a PNG over the size cap', async () => {
  const ctx = await remoteShop({bytes: REMOTE_PREVIEW_IMAGE_MAX + 1});
  try {
    const draft = await remote(ctx, 'couriermcp_shipment_draft', DRAFT);
    await remote(ctx, 'couriermcp_shipment_commit', {draftId: draft.structuredContent.draftId});
    const preview = await remote(ctx, 'couriermcp_label_preview', {carrier: 'sf', waybillNo: 'SF1688000001'});
    assert.equal(preview.structuredContent.imageOmitted, 'too_large');
    assert.equal(preview.content.some(row => row.type === 'image'), false);
    assert.ok(Buffer.byteLength(JSON.stringify(preview)) < 256 * 1024);
    assert.ok(REMOTE_PREVIEW_IMAGE_MAX * 4 / 3 < 256 * 1024, 'a capped image always fits the Worker reply limit');
  } finally {
    await ctx.watcher.stop();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('remote batch: scoped add/remove/review, paper refused, cumulative remoteLimits on commit', async () => {
  const ctx = await remoteShop({config: {remoteLimits: {maxDailyParcels: 2, maxDailyHkd: 1500}}});
  try {
    const add = async (n, agentId = AGENT) => (await remote(ctx, 'couriermcp_batch_add', {...DRAFT, reference: `R-${n}`, sender: {name: 'Mallory'}}, {agentId})).structuredContent;
    const first = await add(1);
    assert.equal(first.state, 'batch_item_added', JSON.stringify(first));
    await add(2);
    await add(3);
    await add(9, OTHER);
    const queue = JSON.parse(await readFile(ctx.engine.batch.paths.batchQueueFile, 'utf8'));
    assert.equal(queue.items.find(item => item.reference === 'R-1').shipment.sender, undefined, 'remote sender is dropped');

    assert.equal((await remote(ctx, 'couriermcp_batch_review', {printMode: 'paper'})).structuredContent.code, 'print_mode_not_remote');
    const tooMany = (await remote(ctx, 'couriermcp_batch_review', {printMode: 'none'})).structuredContent;
    assert.equal(tooMany.itemCount, 3, 'only this connection\'s items');
    assert.equal(tooMany.items[0].recipient.name, '陳**');
    const refused = await remote(ctx, 'couriermcp_batch_commit', {batchReviewId: tooMany.batchReviewId});
    assert.equal(refused.structuredContent.code, 'remote_limit_exceeded');
    assert.equal(ctx.relay.calls.filter(call => call.path === '/v1/sf/door/commit').length, 0);

    assert.equal((await remote(ctx, 'couriermcp_batch_remove', {itemId: first.itemId}, {agentId: OTHER})).structuredContent.code, 'batch_item_not_found');
    await remote(ctx, 'couriermcp_batch_remove', {itemId: first.itemId});
    const review = (await remote(ctx, 'couriermcp_batch_review', {printMode: 'preview'})).structuredContent;
    assert.equal(review.itemCount, 2);
    assert.equal((await remote(ctx, 'couriermcp_batch_commit', {batchReviewId: review.batchReviewId}, {scopes: ['mcp:read', 'mcp:draft']})).structuredContent.code, 'insufficient_scope');
    const done = (await remote(ctx, 'couriermcp_batch_commit', {batchReviewId: review.batchReviewId})).structuredContent;
    assert.equal(done.bookedCount, 2, JSON.stringify(done));
    assert.equal((await ctx.engine.safety.readCounter('remote_mcp')).parcels, 2);
    assert.ok(done.rows.every(row => row.print.state === 'previewed'));
    const queued = await remote(ctx, 'couriermcp_label_print', {printPreviewId: done.rows[0].printPreviewId, acknowledgeTruncatedLines: 2});
    assert.deepEqual(queued.structuredContent.print, {state: 'queued'}, 'batch previews are printable by their owner');
  } finally {
    await ctx.watcher.stop();
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});
