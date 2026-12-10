import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runtimePaths} from '../src/core/paths.mjs';
import {
  PRINT_PREVIEW_TTL_MS,
  assertTruncationAcknowledged,
  consumePrintPreview,
  issuePrintPreviewId,
  verifyPrintPreviewId,
} from '../src/print/paper-guard.mjs';

const fields = {waybillNo: 'SF1688000001', carrier: 'sf', sheetSha256: 'a'.repeat(64), textFit: 'full', textPt: 12, textLinesOmitted: 0, labelSource: 'sf.cloud_print'};

test('printPreviewId: HMAC under a private local key, valid for 24h', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-pp-'));
  try {
    const now = 1_765_000_000_000;
    const {printPreviewId, payload} = await issuePrintPreviewId(dataDir, fields, {now});
    assert.match(printPreviewId, /^pp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    assert.equal(payload.expiresAt - payload.createdAt, PRINT_PREVIEW_TTL_MS);
    assert.equal(PRINT_PREVIEW_TTL_MS, 24 * 3600 * 1000);
    const keyFile = runtimePaths(dataDir).printPreviewKeyFile;
    if (process.platform !== 'win32') assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
    assert.equal(Buffer.from((await readFile(keyFile, 'utf8')).trim(), 'base64').length, 32);

    const verified = await verifyPrintPreviewId(dataDir, printPreviewId, {now: now + PRINT_PREVIEW_TTL_MS - 1});
    assert.deepEqual([verified.waybillNo, verified.sheetSha256, verified.carrier], [fields.waybillNo, fields.sheetSha256, 'sf']);
    await assert.rejects(verifyPrintPreviewId(dataDir, printPreviewId, {now: now + PRINT_PREVIEW_TTL_MS}), {code: 'print_preview_expired'});
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
});

test('printPreviewId: edited payload or MAC is tampered; garbage is invalid; another machine\'s id fails', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-pp-'));
  const other = await mkdtemp(join(tmpdir(), 'cmcp-pp-'));
  try {
    const {printPreviewId} = await issuePrintPreviewId(dataDir, fields);
    const [prefix, body, mac] = printPreviewId.split('.');
    const edited = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    edited.sheetSha256 = 'b'.repeat(64);
    const forged = `${prefix}.${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${mac}`;
    await assert.rejects(verifyPrintPreviewId(dataDir, forged), {code: 'print_preview_tampered'});
    await assert.rejects(verifyPrintPreviewId(dataDir, `${prefix}.${body}.${mac.slice(0, -2)}AA`), {code: 'print_preview_tampered'});
    for (const bad of [null, '', 'pp1.x', 'pp2.a.b', 'draft_123']) await assert.rejects(verifyPrintPreviewId(dataDir, bad), {code: 'print_preview_invalid'});
    await assert.rejects(verifyPrintPreviewId(other, printPreviewId), {code: 'print_preview_tampered'});
    await assert.rejects(issuePrintPreviewId(dataDir, {...fields, waybillNo: '../x'}), {code: 'invalid_waybill'});
    await assert.rejects(issuePrintPreviewId(dataDir, {...fields, sheetSha256: 'nope'}), {code: 'print_preview_invalid'});
  } finally {
    await rm(dataDir, {recursive: true, force: true});
    await rm(other, {recursive: true, force: true});
  }
});

test('printPreviewId: single use, and truncation needs the exact omitted-line acknowledgement', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-pp-'));
  try {
    const {printPreviewId} = await issuePrintPreviewId(dataDir, {...fields, textFit: 'truncated', textPt: 11, textLinesOmitted: 7});
    const payload = await verifyPrintPreviewId(dataDir, printPreviewId);
    assert.throws(() => assertTruncationAcknowledged(payload, undefined), {code: 'truncated_ack_required', textLinesOmitted: 7, notSent: true});
    assert.throws(() => assertTruncationAcknowledged(payload, 6), {code: 'truncated_ack_required'});
    assertTruncationAcknowledged(payload, 7);
    assertTruncationAcknowledged({...payload, textFit: 'reduced'}, undefined);

    await consumePrintPreview(dataDir, payload);
    await assert.rejects(verifyPrintPreviewId(dataDir, printPreviewId), {code: 'print_preview_used'});
    await assert.rejects(consumePrintPreview(dataDir, payload), {code: 'print_preview_used'});
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
});
