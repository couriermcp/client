import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {
  MCP_PROMPTS,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_VERSIONS,
  MCP_TOOLS,
  SERVER_INSTRUCTIONS,
  createMcpSession,
  handleMcpJsonRpc,
  runMcpStdio,
  sanitizeResponse,
} from '../src/adapters/mcp/protocol.mjs';
import {createRestServer} from '../src/adapters/rest/server.mjs';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import * as E from '../src/core/e2ee.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {REMOTE_PREVIEW_IMAGE_MAX} from '../src/core/remote-mcp.mjs';
import {RelayWatcher} from '../src/core/watch.mjs';
import {issuePrintPreviewId} from '../src/print/paper-guard.mjs';
import {FakeRelay, makeShop} from './relay-fakes.mjs';

function rawHttp({port, method = 'GET', path = '/', headers = {}, body = null}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({hostname: '127.0.0.1', port, method, path, headers}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function makeFakeEngine(overrides = {}) {
  return {
    getStatus: async () => ({approvalMode: 'confirm_each', hasApiKey: true, channels: {'sf.app': {active: false}}}),
    doctor: async () => ({
      checks: {node22Plus: {ok: true}},
      channels: {'sf.app': {active: false}},
      config: {shopName: 'Test', apiKey: 'should_never_leak', sender: {phone: '91234567'}},
      onboarding: {ready: false},
      nextStep: {tool: 'couriermcp_auth_login'},
    }),
    maskedConfig: async () => ({shopName: 'Test', sender: {phone: '****4567'}, sf: {monthlyAccount: '******1234'}}),
    batchQueueView: async () => ({revision: 1, queuedCount: 0, items: []}),
    ...overrides,
  };
}

test('initialize includes SERVER_INSTRUCTIONS and negotiates both 2025-06-18 and 2025-03-26', async () => {
  const engine = makeFakeEngine({
    products: {list: async () => ({rev: 1, items: []})},
  });

  // Default / 2025-06-18 session includes structuredContent
  const juneSession = createMcpSession(engine);
  const juneInit = await juneSession.handleMessage({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}});
  assert.equal(juneInit.result.protocolVersion, MCP_PROTOCOL_VERSION);
  assert.equal(juneInit.result.instructions, SERVER_INSTRUCTIONS);
  assert.ok(juneInit.result.instructions.includes('couriermcp_doctor'));
  assert.ok(juneInit.result.capabilities.logging);
  assert.deepEqual(MCP_SUPPORTED_VERSIONS, ['2025-06-18', '2025-03-26']);

  const juneCall = await juneSession.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {name: 'couriermcp_products_list', arguments: {}},
  });
  assert.deepEqual(juneCall.result.structuredContent, {rev: 1, items: []});

  // 2025-03-26 fallback session omits structuredContent and outputSchema
  const marchSession = createMcpSession(engine);
  const marchInit = await marchSession.handleMessage({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}});
  assert.equal(marchInit.result.protocolVersion, '2025-03-26');
  assert.equal(marchInit.result.instructions, SERVER_INSTRUCTIONS);

  const marchList = await marchSession.handleMessage({jsonrpc: '2.0', id: 2, method: 'tools/list'});
  assert.ok(marchList.result.tools.every(tool => !Object.hasOwn(tool, 'outputSchema')));

  const marchCall = await marchSession.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {name: 'couriermcp_products_list', arguments: {}},
  });
  assert.equal('structuredContent' in marchCall.result, false, '2025-03-26 omits structuredContent');
  assert.equal(JSON.parse(marchCall.result.content[0].text).rev, 1);
});

test('all 24 MCP tools expose valid annotations matching read-only vs destructive semantics', () => {
  assert.equal(MCP_TOOLS.length, 24);
  for (const tool of MCP_TOOLS) {
    assert.ok(tool.annotations && typeof tool.annotations === 'object', `${tool.name} missing annotations`);
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations[hint], 'boolean', `${tool.name}.annotations.${hint} must be boolean`);
    }
  }
  const byName = Object.fromEntries(MCP_TOOLS.map(t => [t.name, t.annotations]));
  for (const ro of ['couriermcp_doctor', 'couriermcp_auth_status', 'couriermcp_action_poll', 'couriermcp_shipment_track', 'couriermcp_shipment_list', 'couriermcp_products_list']) {
    assert.equal(byName[ro].readOnlyHint, true, ro);
    assert.equal(byName[ro].destructiveHint, false, ro);
  }
  for (const dest of ['couriermcp_shipment_commit', 'couriermcp_cancel_commit', 'couriermcp_label_print', 'couriermcp_batch_commit']) {
    assert.equal(byName[dest].destructiveHint, true, dest);
    assert.equal(byName[dest].readOnlyHint, false, dest);
  }
});

test('resources/templates/list, logging/setLevel, notifications/cancelled, and batch rejection', async () => {
  const engine = makeFakeEngine();
  const session = createMcpSession(engine);

  const templates = await session.handleMessage({jsonrpc: '2.0', id: 1, method: 'resources/templates/list'});
  assert.deepEqual(templates.result, {resourceTemplates: []});

  const setLevel = await session.handleMessage({jsonrpc: '2.0', id: 2, method: 'logging/setLevel', params: {level: 'warning'}});
  assert.deepEqual(setLevel.result, {});
  assert.equal(session.getState().logLevel, 'warning');

  const cancelled = await session.handleMessage({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 99}});
  assert.equal(cancelled, null);

  const batchErr = await session.handleMessage([{jsonrpc: '2.0', id: 1, method: 'ping'}]);
  assert.equal(batchErr.error.code, -32600);
});

test('tools/call validates inputSchema and forwards new parity parameters', async () => {
  const seen = [];
  const engine = makeFakeEngine({
    draftShipment: async args => { seen.push(['draft', args]); return {draftId: 'draft_1', carrier: args.carrier}; },
    authRenew: async args => { seen.push(['renew', args]); return {state: 'monthly_ok', channel: args.channel}; },
    actionPoll: async args => { seen.push(['poll', args]); return {actionId: args.actionId, status: 'awaiting_human'}; },
    shipmentTrack: async args => { seen.push(['track', args]); return {found: true, lookupKind: args.lookupKind, jobKey: args.jobKey, channel: args.channel}; },
    cancelPreview: async args => { seen.push(['cancel', args]); return {cancelPreviewId: 'cancel_1', jobKey: args.jobKey, pickupType: args.pickupType}; },
    batchCommit: async args => { seen.push(['batchCommit', args]); return {state: 'batch_done', failFast: args.failFast}; },
  });

  // Missing required field -> -32602
  const missingReq = await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {name: 'couriermcp_action_poll', arguments: {}},
  });
  assert.equal(missingReq.error.code, -32602);

  // Additional property disallowed -> -32602
  const badExtra = await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {name: 'couriermcp_action_cancel', arguments: {actionId: 'act_1', unknownField: true}},
  });
  assert.equal(badExtra.error.code, -32602);

  // Invalid enum -> -32602
  const badEnum = await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {name: 'couriermcp_auth_renew', arguments: {channel: 'invalid.channel'}},
  });
  assert.equal(badEnum.error.code, -32602);

  // Draft allows omitting payMethod and using recipient.mobile
  const draftOk = await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'couriermcp_shipment_draft',
      arguments: {carrier: 'jd', recipient: {name: '陳生', mobile: '91234567', address: '觀塘道 1 號'}},
    },
  });
  assert.equal(draftOk.result.structuredContent.draftId, 'draft_1');
  assert.equal(seen[0][1].recipient.phone, '91234567');

  // auth_renew supports jd.monthly_check
  const monthly = await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {name: 'couriermcp_auth_renew', arguments: {channel: 'jd.monthly_check'}},
  });
  assert.equal(monthly.result.structuredContent.channel, 'jd.monthly_check');

  // action_poll accepts waitSeconds
  await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {name: 'couriermcp_action_poll', arguments: {actionId: 'act_1', waitSeconds: 12}},
  });
  assert.equal(seen.find(x => x[0] === 'poll')[1].waitSec, 12);

  // track, cancel_preview, batch_commit forward new params
  await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {name: 'couriermcp_shipment_track', arguments: {carrier: 'jd', lookupKind: 'detail', jobKey: 'jd:REF-1', channel: 'web'}},
  });
  await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: {name: 'couriermcp_cancel_preview', arguments: {carrier: 'sf', jobKey: 'sf:REF-1', channel: 'auto', pickupType: '2'}},
  });
  await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: {name: 'couriermcp_batch_commit', arguments: {batchReviewId: 'br_1', failFast: true}},
  });
  assert.equal(seen.find(x => x[0] === 'track')[1].jobKey, 'jd:REF-1');
  assert.equal(seen.find(x => x[0] === 'cancel')[1].pickupType, '2');
  assert.equal(seen.find(x => x[0] === 'batchCommit')[1].failFast, true);
});

test('sanitizeResponse strips sensitive secret keys while keeping safe tool IDs', () => {
  const cleaned = sanitizeResponse({
    draftId: 'draft_abc',
    actionId: 'act_123',
    printPreviewId: 'pp_1',
    batchReviewId: 'br_1',
    cancelPreviewId: 'cp_1',
    shopId: 'shop_1',
    hasApiKey: true,
    password: 'p',
    passwd: 'p2',
    secret: 's',
    token: 't',
    cookie: 'c',
    cookies: ['c1'],
    authorization: 'Bearer x',
    apiKey: 'cmcp_live_secret',
    nested: {
      a2: 'a2val',
      tgt: 'tgtval',
      wsKey: 'ws',
      wjmpkey: 'wj',
      pt_key: 'pt',
      csrf: 'cs',
      sessionId: 'sid',
      waybillNo: 'SF1234567890',
    },
  });
  assert.deepEqual(cleaned, {
    draftId: 'draft_abc',
    actionId: 'act_123',
    printPreviewId: 'pp_1',
    batchReviewId: 'br_1',
    cancelPreviewId: 'cp_1',
    shopId: 'shop_1',
    hasApiKey: true,
    nested: {waybillNo: 'SF1234567890'},
  });
});

test('couriermcp_label_preview attaches ImageContent when thumbnailPngBase64 present and omits when includeThumbnail:false', async () => {
  const thumbB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64');
  const seen = [];
  const engine = makeFakeEngine({
    labelPreview: async args => {
      seen.push(args);
      return {
        state: 'label_preview',
        printPreviewId: 'pp_thumb.1',
        sheet: '/tmp/SF1234567890-half-page.png',
        textFit: 'fit',
        textLinesOmitted: 0,
        thumbnailPngBase64: args.includeThumbnail === false ? null : thumbB64,
        thumbnailMimeType: 'image/png',
        thumbnailBytes: 8,
      };
    },
  });

  const withThumb = await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {name: 'couriermcp_label_preview', arguments: {carrier: 'sf', waybillNo: 'SF1234567890', packingListText: '濾杯 x1'}},
  });
  assert.equal(seen[0].packingListText, '濾杯 x1');
  assert.equal(withThumb.result.content.length, 2);
  assert.equal(withThumb.result.content[0].type, 'text');
  assert.equal(withThumb.result.content[0].text.includes(thumbB64), false, 'base64 not duplicated in text block');
  assert.equal('thumbnailPngBase64' in withThumb.result.structuredContent, false);
  assert.deepEqual(withThumb.result.content[1], {type: 'image', mimeType: 'image/png', data: thumbB64});

  const noThumb = await handleMcpJsonRpc(engine, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {name: 'couriermcp_label_preview', arguments: {carrier: 'sf', waybillNo: 'SF1234567890', includeThumbnail: false}},
  });
  assert.equal(noThumb.result.content.length, 1);
  assert.equal(noThumb.result.content.some(block => block.type === 'image'), false);
});

test('resources and prompts provide enriched doctor status, carrier schemas, and full setup/ship guidance', async () => {
  const engine = makeFakeEngine();
  const readRes = async uri => JSON.parse((await handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: 1, method: 'resources/read', params: {uri}})).result.contents[0].text);

  const status = await readRes('couriermcp://status');
  assert.ok(status.onboarding);
  assert.ok(status.nextStep);
  assert.equal(status.config.sender.phone, '****4567');
  assert.equal(JSON.stringify(status).includes('should_never_leak'), false);

  const sfSchema = await readRes('couriermcp://schema/sf');
  assert.ok(sfSchema.example);
  assert.deepEqual(Object.keys(sfSchema.payMethods), ['1', '2', '4']);

  const jdSchema = await readRes('couriermcp://schema/jd');
  assert.ok(jdSchema.example);
  assert.deepEqual(Object.keys(jdSchema.routes), ['pathA', 'pathB', 'pathC']);
  assert.match(jdSchema.expressReason, /特快/);

  const setupPrompt = (await handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: 2, method: 'prompts/get', params: {name: 'courier-setup'}})).result.messages[0].content.text;
  for (const token of ['onboarding', 'nextStep', 'desktopUrl', 'mobileUrl', 'jd.portal', '⌘Q', 'couriermcp_shipment_draft', 'couriermcp_label_preview']) {
    assert.ok(setupPrompt.includes(token), `courier-setup missing ${token}`);
  }

  const shipPrompt = (await handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: 3, method: 'prompts/get', params: {name: 'ship-parcel', arguments: {carrier: 'jd'}}})).result.messages[0].content.text;
  for (const token of ['approvalMode', 'book_uncertain', 'couriermcp_shipment_track']) {
    assert.ok(shipPrompt.includes(token), `ship-parcel missing ${token}`);
  }
  assert.equal(MCP_PROMPTS.length, 4);
});

test('runMcpStdio recovers interrupted jobs, guards stdout, serializes frames, and shuts down actions on close', async () => {
  const events = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = [];
  output.on('data', chunk => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
      frames.push(JSON.parse(line));
    }
  });

  const engine = makeFakeEngine({
    recoverInterruptedJobs: async () => {
      await new Promise(r => setTimeout(r, 20));
      events.push('recovered');
    },
    actionManager: {
      shutdown: async () => { events.push('shutdown'); },
    },
    products: {
      list: async () => {
        events.push('list_start');
        console.log('stray_stdout_log_must_go_to_stderr');
        await new Promise(r => setTimeout(r, 15));
        events.push('list_end');
        return {rev: 2, items: []};
      },
    },
  });

  const origErr = console.error;
  const stderrLines = [];
  console.error = (...args) => stderrLines.push(args.join(' '));
  try {
    const rl = runMcpStdio(engine, {input, output, installSignalHandlers: false, guardStdout: true});
    input.write(`${JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}})}\n`);
    input.write(`${JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'couriermcp_products_list', arguments: {}}})}\n`);
    input.write(`${JSON.stringify({jsonrpc: '2.0', id: 3, method: 'ping'})}\n`);
    input.end();
    await rl.done;

    assert.equal(frames.length, 3);
    assert.deepEqual(frames.map(f => f.id), [1, 2, 3]);
    assert.equal(frames[0].result.protocolVersion, '2025-03-26');
    assert.equal('structuredContent' in frames[1].result, false, 'stdio session remembers negotiated 2025-03-26');
    assert.deepEqual(events, ['recovered', 'list_start', 'list_end', 'shutdown']);
    assert.ok(stderrLines.some(line => line.includes('stray_stdout_log_must_go_to_stderr')));
  } finally {
    console.error = origErr;
  }
});

test('RemoteMcpHost uses thumbnailPngBase64 for label_preview even when full sheet exceeds 180KB', async () => {
  const shop = await makeShop({relay: new FakeRelay()});
  const thumbB64 = Buffer.alloc(1024, 9).toString('base64');
  const seenPreview = [];
  const printer = {
    async ready() { return true; },
    async labelPreview(job) {
      seenPreview.push(job);
      const sheet = join(shop.dataDir, `${job.waybillNo}-half-page.png`);
      const bigPng = Buffer.alloc(REMOTE_PREVIEW_IMAGE_MAX + 5000, 7);
      await writeFile(sheet, bigPng);
      const fields = {waybillNo: job.waybillNo, carrier: job.carrier, sheetSha256: createHash('sha256').update(bigPng).digest('hex'), textFit: 'fit', textPt: 11, textLinesOmitted: 0};
      const {printPreviewId} = await issuePrintPreviewId(shop.dataDir, fields);
      return {
        state: 'label_preview',
        printPreviewId,
        sheet,
        ...fields,
        thumbnailPngBase64: job.includeThumbnail === false ? null : thumbB64,
        thumbnailMimeType: 'image/png',
        thumbnailBytes: 1024,
      };
    },
  };
  const watcher = new RelayWatcher({dataDir: shop.dataDir, engine: shop.engine, printer, useWebSocket: false});
  await watcher.start({connect: false});
  const callRemote = async (name, args = {}) => {
    const callId = E.randomId22();
    await watcher.handleWork({
      mcpCalls: [{
        v: 1,
        type: 'mcp_call',
        callId,
        agentId: 'AgentAgent1',
        scopes: ['mcp:read', 'mcp:draft', 'mcp:commit', 'mcp:print'],
        deadlineAt: Date.now() + 25000,
        serverTime: Date.now(),
        call: {name, arguments: args},
      }],
    });
    return shop.relay.mcpReplies.get(callId);
  };
  try {
    const draft = await callRemote('couriermcp_shipment_draft', {
      carrier: 'sf',
      weightKg: 1,
      cargoName: '咖啡濾杯',
      recipient: {name: '陳大文', mobile: '91234567', address: '觀塘道 1 號', district: 'kwun_tong'},
    });
    await callRemote('couriermcp_shipment_commit', {draftId: draft.structuredContent.draftId});

    const preview = await callRemote('couriermcp_label_preview', {carrier: 'sf', waybillNo: 'SF1688000001', packingListText: '手沖壺 x1'});
    assert.equal(preview.isError, false, JSON.stringify(preview));
    assert.equal(seenPreview[0].packingListText, '手沖壺 x1');
    assert.equal('thumbnailPngBase64' in preview.structuredContent, false);
    const img = preview.content.find(c => c.type === 'image');
    assert.ok(img, 'uses small thumbnailPngBase64 despite huge full-res sheet');
    assert.equal(img.data, thumbB64);

    const noThumb = await callRemote('couriermcp_label_preview', {carrier: 'sf', waybillNo: 'SF1688000001', includeThumbnail: false});
    assert.equal(noThumb.content.some(c => c.type === 'image'), false);

    const sfOnly = await callRemote('couriermcp_auth_status', {carrier: 'sf'});
    assert.deepEqual(Object.keys(sfOnly.structuredContent.channels).sort(), ['sf.app', 'sf.website']);
  } finally {
    await watcher.stop();
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});

test('Streamable HTTP /mcp: sessions, DELETE 204, unknown 404, GET 405, Accept 406, 401 WWW-Authenticate, allowedHosts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-http-parity-'));
  let shutdownCalled = 0;
  const config = {...createDefaultConfig(), apiUrl: 'http://worker.local'};
  const engine = new CourierEngine({
    dataDir: dir,
    config,
    workerFetchImpl: async () => new Response(JSON.stringify({ok: true, status: 'healthy'}), {status: 200}),
  });
  engine._actions = {shutdown: async () => { shutdownCalled += 1; }};

  const srv = await createRestServer({
    engine,
    port: 0,
    bearerToken: config.localApiBearerToken,
    allowedHosts: ['shop.tailnet.ts.net'],
  });
  const auth = {Authorization: `Bearer ${config.localApiBearerToken}`};

  try {
    // 401 includes WWW-Authenticate: Bearer
    const unauth = await rawHttp({port: srv.port, method: 'POST', path: '/mcp'});
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers['www-authenticate'], 'Bearer');

    // Exact-port localhost check blocks wrong-port Host and Origin
    const wrongPortHost = await rawHttp({
      port: srv.port,
      method: 'GET',
      path: '/health',
      headers: {...auth, Host: '127.0.0.1:9999'},
    });
    assert.equal(wrongPortHost.status, 403);

    const wrongPortOrigin = await rawHttp({
      port: srv.port,
      method: 'GET',
      path: '/health',
      headers: {...auth, Origin: 'http://127.0.0.1:9999'},
    });
    assert.equal(wrongPortOrigin.status, 403);

    // Configured allowedHosts works for Host and https Origin
    const customHost = await rawHttp({
      port: srv.port,
      method: 'GET',
      path: '/health',
      headers: {...auth, Host: 'shop.tailnet.ts.net', Origin: 'https://shop.tailnet.ts.net'},
    });
    assert.equal(customHost.status, 200);

    // GET /mcp -> 405 with Allow: POST, DELETE
    const getMcp = await rawHttp({port: srv.port, method: 'GET', path: '/mcp', headers: auth});
    assert.equal(getMcp.status, 405);
    assert.equal(getMcp.headers.allow, 'POST, DELETE');

    // Accept: text/html -> 406
    const badAccept = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/mcp',
      headers: {...auth, Accept: 'text/html', 'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize'}),
    });
    assert.equal(badAccept.status, 406);

    // Unsupported MCP-Protocol-Version -> 400
    const badVer = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/mcp',
      headers: {...auth, 'Content-Type': 'application/json', 'MCP-Protocol-Version': '1999-01-01'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize'}),
    });
    assert.equal(badVer.status, 400);

    // Non-init POST without Mcp-Session-Id -> 400
    const noSid = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/mcp',
      headers: {...auth, 'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'}),
    });
    assert.equal(noSid.status, 400);

    // Unknown Mcp-Session-Id -> 404
    const unknownSid = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/mcp',
      headers: {...auth, 'Content-Type': 'application/json', 'Mcp-Session-Id': 'does-not-exist'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'}),
    });
    assert.equal(unknownSid.status, 404);

    // Initialize issues Mcp-Session-Id and MCP-Protocol-Version
    const init = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/mcp',
      headers: {...auth, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}}),
    });
    assert.equal(init.status, 200);
    const sid = init.headers['mcp-session-id'];
    assert.ok(sid && sid.length >= 16);
    assert.equal(init.headers['mcp-protocol-version'], '2025-06-18');
    assert.ok(JSON.parse(init.body).result.instructions);

    // Notification returns 202
    const notif = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/mcp',
      headers: {...auth, 'Content-Type': 'application/json', 'Mcp-Session-Id': sid},
      body: JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}),
    });
    assert.equal(notif.status, 202);

    // Tool call on active session succeeds
    const toolsList = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/mcp',
      headers: {...auth, 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-06-18'},
      body: JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/list'}),
    });
    assert.equal(toolsList.status, 200);
    assert.equal(JSON.parse(toolsList.body).result.tools.length, 24);

    // DELETE /mcp terminates session with 204 and cleans up actions
    const del = await rawHttp({
      port: srv.port,
      method: 'DELETE',
      path: '/mcp',
      headers: {...auth, 'Mcp-Session-Id': sid},
    });
    assert.equal(del.status, 204);
    assert.equal(shutdownCalled, 1);

    // Subsequent POST /mcp with deleted session -> 404
    const afterDel = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/mcp',
      headers: {...auth, 'Content-Type': 'application/json', 'Mcp-Session-Id': sid},
      body: JSON.stringify({jsonrpc: '2.0', id: 3, method: 'ping'}),
    });
    assert.equal(afterDel.status, 404);
  } finally {
    await srv.close();
    await rm(dir, {recursive: true, force: true});
  }
});
