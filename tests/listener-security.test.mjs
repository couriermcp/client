import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request as httpRequest} from 'node:http';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {startLocalApiServer} from '../src/adapters/rest/server.mjs';
import {startLocalDeskServer} from '../src/adapters/desk/server.mjs';
import {parseLocalChatOrders} from '../src/adapters/desk/chat-parser.mjs';

function rawHttp({port, method = 'GET', path = '/', headers = {}, body = null}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({hostname: '127.0.0.1', port, method, path, headers}, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('Listener #2 (API/MCP) blocks DNS rebinding Host, cross-origin Origin, and missing Bearer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-api-sec-'));
  const config = {...createDefaultConfig(), apiUrl: 'http://worker.local'};
  const engine = new CourierEngine({
    dataDir: dir,
    config,
    workerFetchImpl: async () => new Response(JSON.stringify({ok: true, status: 'healthy'}), {status: 200}),
  });
  const srv = await startLocalApiServer({engine, port: 0, bearerToken: config.localApiBearerToken});

  try {
    // 1. DNS rebinding host rejected
    const badHost = await rawHttp({
      port: srv.port,
      path: '/api/v1/status',
      headers: {Host: 'evil.attacker.com', Authorization: `Bearer ${config.localApiBearerToken}`},
    });
    assert.equal(badHost.status, 403);

    // 2. Cross-origin browser request rejected
    const badOrigin = await rawHttp({
      port: srv.port,
      path: '/api/v1/status',
      headers: {
        Host: `127.0.0.1:${srv.port}`,
        Origin: 'https://evil.example',
        Authorization: `Bearer ${config.localApiBearerToken}`,
      },
    });
    assert.equal(badOrigin.status, 403);

    // 3. Missing Bearer rejected
    const noAuth = await rawHttp({port: srv.port, path: '/api/v1/status'});
    assert.equal(noAuth.status, 401);

    // 4. Valid local Bearer succeeds
    const ok = await rawHttp({
      port: srv.port,
      path: '/api/v1/openapi.json',
      headers: {Authorization: `Bearer ${config.localApiBearerToken}`},
    });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).openapi, '3.1.0');
  } finally {
    await srv.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('Listener #3 (Web Order Helper) parses Cantonese chat 100% locally, enforces CSRF, and blocks auto-commit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-desk-sec-'));
  let workerCalls = 0;
  const config = {...createDefaultConfig(), approvalMode: 'auto', apiUrl: 'http://worker.local', apiKey: 'cmcp_live_1'};
  const engine = new CourierEngine({
    dataDir: dir,
    config,
    workerFetchImpl: async () => {
      workerCalls++;
      return new Response(JSON.stringify({ok: true, action: 'done', result: {quote: {amountHkd: 32}}}), {status: 200});
    },
  });
  const desk = await startLocalDeskServer({engine, port: 0});

  try {
    // Direct local parser test
    const parsed = parseLocalChatOrders('陳大文 91234567\n觀塘巧明街111號3樓A室\n要：手沖咖啡濾杯禮盒 x1\n\n---\n李小姐 6234 5678\n沙田正街18號新城市廣場');
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].recipient.district, '觀塘區');
    assert.equal(parsed[0].recipient.phone, '91234567');
    assert.equal(parsed[1].recipient.district, '沙田區');

    // Without cookie -> 403
    const noCookie = await rawHttp({port: desk.port, method: 'POST', path: '/desk/parse', body: JSON.stringify({rawText: 'hi'})});
    assert.equal(noCookie.status, 403);

    // With cookie but cross-site Sec-Fetch-Site -> 403
    const crossSite = await rawHttp({
      port: desk.port,
      method: 'POST',
      path: '/desk/parse',
      headers: {Cookie: `desk_sid=${desk.sessionToken}`, 'Sec-Fetch-Site': 'cross-site', 'X-Desk-CSRF': desk.csrfToken},
      body: JSON.stringify({rawText: '陳大文 91234567'}),
    });
    assert.equal(crossSite.status, 403);

    // Valid local /desk/parse makes ZERO calls to cloud Worker!
    const validParse = await rawHttp({
      port: desk.port,
      method: 'POST',
      path: '/desk/parse',
      headers: {
        Cookie: `desk_sid=${desk.sessionToken}`,
        'Sec-Fetch-Site': 'same-origin',
        'X-Desk-CSRF': desk.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({rawText: '陳大文 91234567\n觀塘巧明街111號3樓A室'}),
    });
    assert.equal(validParse.status, 200);
    assert.equal(workerCalls, 0, 'raw chat parsing must stay 100% local!');

    // Draft created from /desk/draft can NEVER auto-commit even when approvalMode === "auto"!
    const deskDraftRes = await rawHttp({
      port: desk.port,
      method: 'POST',
      path: '/desk/draft',
      headers: {
        Cookie: `desk_sid=${desk.sessionToken}`,
        'Sec-Fetch-Site': 'same-origin',
        'X-Desk-CSRF': desk.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({carrier: 'sf', payMethod: 'sender', recipient: {name: '陳大文', phone: '91234567', address: '觀塘巧明街111號'}}),
    });
    assert.equal(deskDraftRes.status, 200);
    const {result: draft} = JSON.parse(deskDraftRes.body);
    await assert.rejects(
      () => engine.commitShipment({draftId: draft.draftId, auto: true}),
      err => err.code === 'desk_chat_cannot_auto_commit',
    );
  } finally {
    await desk.close();
    await rm(dir, {recursive: true, force: true});
  }
});
