import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {extractResponseTlvs, sealLocalPacket, teaEncrypt} from '../src/core/packet-sealer.mjs';
import {handleMcpJsonRpc} from '../src/adapters/mcp/protocol.mjs';
import {assertHalfPagePngBuffer, EXPECTED_SHEET_HEIGHT, EXPECTED_SHEET_WIDTH, PrintJournal} from '../src/print/paper-guard.mjs';

function makeMinimalPng(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('Option B packet_seal: local TEA + password TLV sealing & secret-isolating TLV extraction', () => {
  const prefix = Buffer.alloc(31);
  const suffix = Buffer.from([0x00, 0x97, 0x00, 0x04, 0, 0, 0, 4]);
  const key = Buffer.from('0123456789abcdef', 'utf8');
  const sealed = sealLocalPacket({
    prefixBase64: prefix.toString('base64'),
    suffixBase64: suffix.toString('base64'),
    localSlots: [{kind: 'username_md5_password_tlv', tag: 2}],
  }, {username: 'merchant01', password: 'SuperSecretPassword!'}, {key});

  assert.ok(sealed.body.length > 32);

  // Build a simulated carrier binary response (31-byte header, replyCode at offset 30, TLVs at offset 31)
  const hdr = Buffer.alloc(31);
  hdr.writeUInt32BE(1, 14);
  hdr.writeUInt16BE(39, 22);
  hdr.writeUInt16BE(3, 24);
  hdr.writeInt8(0, 30);
  const a2Val = Buffer.from('SECRET_A2_BYTES');
  const pinVal = Buffer.from('jd_pin_merchant');
  const ttlVal = Buffer.alloc(8);
  ttlVal.writeUInt32BE(7884000, 0);
  ttlVal.writeUInt32BE(15768000, 4);
  const mkTlv = (t, v) => {
    const h = Buffer.alloc(4);
    h.writeUInt16BE(t, 0);
    h.writeUInt16BE(v.length, 2);
    return Buffer.concat([h, v]);
  };
  const plainResp = Buffer.concat([hdr, mkTlv(10, a2Val), mkTlv(16, pinVal), mkTlv(14, ttlVal)]);
  plainResp.writeUInt16BE(plainResp.length, 0);
  const encResp = teaEncrypt(plainResp, key).toString('base64');

  const decrypted = sealed.decodeResponse(encResp);
  const {localSecrets, nonSecret} = extractResponseTlvs(decrypted, {command: 39, subcommand: 3, sequence: 1});
  assert.equal(localSecrets.pin, 'jd_pin_merchant');
  assert.equal(localSecrets.a2, a2Val.toString('base64url'));
  assert.equal(nonSecret.status, 0);
  assert.equal(nonSecret.refreshSec, 7884000);
  assert.equal(nonSecret.expireSec, 15768000);
  // Ensure secret values are NOT present in nonSecret
  assert.equal(JSON.stringify(nonSecret).includes('jd_pin_merchant'), false);
});

test('MCP protocol + single-use draft replay protection + book_uncertain lock + HTTP 402 upgradeUrl', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-e2e-'));
  let failCommit = false;
  let force402 = false;

  const config = {...createDefaultConfig(), apiUrl: 'http://worker.local', apiKey: 'cmcp_live_1'};
  const engine = new CourierEngine({
    dataDir: dir,
    config,
    workerFetchImpl: async (url) => {
      if (force402) {
        return new Response(JSON.stringify({
          ok: false,
          error: {code: 'subscription_required', message: 'Flat-rate monthly plan required', upgradeUrl: 'https://couriermcp.com/pricing'},
        }), {status: 402});
      }
      if (url.endsWith('/v1/sf/door/commit')) {
        if (failCommit) {
          return new Response(JSON.stringify({
            ok: true, action: 'http_request', stepToken: 'st',
            request: {id: 'r1', carrier: 'sf', authChannel: 'sf.website', method: 'POST', url: 'https://carrier.mock/book', headers: {}, body: '{}'},
          }), {status: 200});
        }
        return new Response(JSON.stringify({ok: true, action: 'done', result: {waybillNo: 'SF1234567890123'}}), {status: 200});
      }
      return new Response(JSON.stringify({ok: true, action: 'done', result: {quote: {amountHkd: 36}}}), {status: 200});
    },
    fetchImpl: async () => { throw new Error('carrier_timeout'); },
  });

  try {
    // 1. MCP initialize & tools/list
    const init = await handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: 1, method: 'initialize'});
    assert.equal(init.result.protocolVersion, '2025-06-18');
    const list = await handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: 2, method: 'tools/list'});
    assert.ok(list.result.tools.some(t => t.name === 'couriermcp_shipment_draft'));

    // 2. Draft & commit via MCP
    const draftResp = await handleMcpJsonRpc(engine, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'couriermcp_shipment_draft',
        arguments: {carrier: 'sf', reference: 'ORD-001', payMethod: 'sender', recipient: {name: 'Lee', phone: '91234567', address: 'Wan Chai'}},
      },
    });
    const draftId = draftResp.result.structuredContent.draftId;
    assert.ok(draftId);

    const commitResp = await handleMcpJsonRpc(engine, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {name: 'couriermcp_shipment_commit', arguments: {draftId}},
    });
    assert.equal(commitResp.result.structuredContent.result.waybillNo, 'SF1234567890123');

    // 3. Replaying the same draftId is idempotent and returns cached commitResult without re-contacting carrier
    const replay = await handleMcpJsonRpc(engine, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {name: 'couriermcp_shipment_commit', arguments: {draftId}},
    });
    assert.ok(!replay.result.isError);
    assert.equal(replay.result.structuredContent.replayed, true);
    assert.equal(replay.result.structuredContent.result.waybillNo, 'SF1234567890123');

    // 4. Uncertain commit locks reference permanently
    const d2 = await engine.draftShipment({carrier: 'sf', reference: 'ORD-002', payMethod: 'sender', recipient: {name: 'Wong', phone: '61234567', address: 'Central'}});
    failCommit = true;
    await assert.rejects(() => engine.commitShipment({draftId: d2.draftId}), err => err.carrierContacted === true);
    failCommit = false;
    await assert.rejects(
      () => engine.draftShipment({carrier: 'sf', reference: 'ORD-002', payMethod: 'sender', recipient: {name: 'Wong', phone: '61234567', address: 'Central'}}),
      err => err.code === 'book_uncertain_locked',
    );

    // 5. HTTP 402 surfaces upgradeUrl cleanly in MCP tool response
    force402 = true;
    const payResp = await handleMcpJsonRpc(engine, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {name: 'couriermcp_resolve_hk_district', arguments: {address: 'Kwun Tong'}},
    });
    assert.equal(payResp.result.isError, true);
    assert.equal(payResp.result.structuredContent.code, 'subscription_required');
    assert.equal(payResp.result.structuredContent.upgradeUrl, 'https://couriermcp.com/pricing');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('paper guard enforces 2970x2100 half-page A4 dimensions and duplicate-print protection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-print-'));
  try {
    assert.deepEqual(
      assertHalfPagePngBuffer(makeMinimalPng(EXPECTED_SHEET_WIDTH, EXPECTED_SHEET_HEIGHT)),
      {width: 2970, height: 2100},
    );
    assert.throws(
      () => assertHalfPagePngBuffer(makeMinimalPng(1200, 800)),
      err => err.code === 'half_page_dimension_mismatch',
    );

    const journal = new PrintJournal(dir);
    await journal.assertCanPrint('SF999');
    await journal.recordPrinted('SF999', {printer: 'Office_Laser'});
    await assert.rejects(() => journal.assertCanPrint('SF999'), err => err.code === 'already_printed');
    await journal.assertCanPrint('SF999', {allowReprint: true});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
