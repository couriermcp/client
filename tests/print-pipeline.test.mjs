import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, readFile, readdir, rm, stat, utimes, writeFile} from 'node:fs/promises';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeLocalHttpRequest} from '../src/core/http-exec.mjs';
import {runtimePaths} from '../src/core/paths.mjs';
import {PrintJournal, WAYBILL_RE, assertWaybill, pngTextChunks} from '../src/print/paper-guard.mjs';
import * as pipeline from '../src/print/pipeline.mjs';
import {FakeRelay, makeShop} from './relay-fakes.mjs';
import {fakeCups, hasPdfRaster, hasPython, jdPortalPdf, sfLabelResponse, sfSlipPages, trustSfGrid} from './print-fixtures.mjs';

const {createHalfPagePrinter, packingSpec, purgeLabelCache} = pipeline;
const SF = 'SF1688000001';
const JD = 'JDX000000000001';

test('waybill regex and two-phase journal: printing -> print_uncertain after a crash', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-journal-'));
  try {
    assert.ok(WAYBILL_RE.test(SF));
    for (const bad of ['sf1688000001', 'SF16880', '../../etc/passwd', 'SF1688000001\n']) assert.throws(() => assertWaybill(bad), {code: 'invalid_waybill'});

    const journal = new PrintJournal(dataDir);
    await journal.beginPrinting(SF);
    assert.equal((await journal.get(SF)).state, 'printing');
    await journal.recover();
    assert.equal((await journal.get(SF)).state, 'print_uncertain');
    await assert.rejects(journal.assertCanPrint(SF), {code: 'print_uncertain'});
    await journal.assertCanPrint(SF, {allowReprint: true});
    await journal.markPrinted(SF, {printer: 'P'});
    await assert.rejects(journal.assertCanPrint(SF), {code: 'already_printed'});

    // abandon() rolls a notSent attempt back to the previous state.
    await journal.beginPrinting(SF, {allowReprint: true});
    await journal.abandon(SF);
    assert.equal((await journal.get(SF)).state, 'printed');
    await journal.beginPrinting('SF1688000002');
    await journal.abandon('SF1688000002');
    assert.equal(await journal.get('SF1688000002'), null);
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
});

test('the old JD refusal and the image-sniffing helper are gone from the pipeline', () => {
  assert.equal('labelImageFromPages' in pipeline, false);
  assert.equal(String(createHalfPagePrinter).includes(['jd', 'label', 'unsupported'].join('_')), false);
});

test('fetchSfLabel runs the localOnly parse step: the label body never goes back to the Worker', async () => {
  const relay = new FakeRelay();
  const pages = sfSlipPages(SF);
  const shop = await makeShop({relay, fetchImpl: async () => sfLabelResponse(pages)()});
  try {
    const label = await shop.engine.fetchSfLabel({appointmentNo: 'APPT0001', waybillNo: SF});
    assert.equal(label.state, 'label_ready');
    assert.deepEqual(label.pages, pages);
    const sent = relay.calls.filter(c => c.path.startsWith('/v1/sf/label'));
    assert.equal(sent.length, 1, 'no follow-up post carrying the label response');
    assert.equal(JSON.stringify(relay.calls).includes('MMM='), false);

    // Works with waybillNo alone (without appointmentNo) and rejects only when both are absent.
    const byWaybillOnly = await shop.engine.fetchSfLabel({waybillNo: 'SF1688000009'});
    assert.equal(byWaybillOnly.state, 'label_ready');
    await assert.rejects(shop.engine.fetchSfLabel({}), {code: 'label_unavailable'});
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});

test('fetchSfLabel reports parse_failed for an unusable carrier response', async () => {
  const shop = await makeShop({fetchImpl: async () => new Response(JSON.stringify({success: false, obj: null}))});
  try {
    const label = await shop.engine.fetchSfLabel({appointmentNo: 'APPT0001', waybillNo: SF});
    assert.deepEqual([label.state, label.reason], ['label_unavailable', 'parse_failed']);
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});

test('fallbackUrls are tried only after a network error or 5xx', async () => {
  const seen = [];
  const fetchImpl = async url => {
    seen.push(url);
    if (url.includes('a.test')) throw new Error('ECONNRESET');
    if (url.includes('b.test')) return new Response('{}', {status: 502});
    return new Response('{"ok":true}', {status: 200});
  };
  const res = await executeLocalHttpRequest({url: 'https://a.test/x', fallbackUrls: ['https://b.test/x', 'https://c.test/x', 'https://d.test/x'], authChannel: 'public.als'}, {fetchImpl});
  assert.deepEqual(seen, ['https://a.test/x', 'https://b.test/x', 'https://c.test/x']);
  assert.deepEqual(res.bodyJson, {ok: true});

  seen.length = 0;
  const notFound = await executeLocalHttpRequest({url: 'https://e.test/x', fallbackUrls: ['https://c.test/x'], authChannel: 'public.als'}, {fetchImpl: async url => { seen.push(url); return new Response('{}', {status: 404}); }});
  assert.equal(notFound.httpStatus, 404);
  assert.deepEqual(seen, ['https://e.test/x'], '4xx is final');
});

test('packing slip spec and 7-day label cache purge (top level and carrier subfolders)', async () => {
  const spec = packingSpec({waybillNo: SF, items: [{name: '濾杯', qty: 2}, 'Beans'], recipient: {name: '陳大文', phone: '91234567', district: '觀塘', address: '觀塘道 1 號'}, remark: 'fragile\nhandle', shopName: '阿May咖啡'});
  assert.deepEqual(spec.items, ['濾杯 × 2', 'Beans']);
  assert.equal(spec.recipientLines.length, 3);
  assert.equal(spec.remark, 'fragile handle');

  const dir = await mkdtemp(join(tmpdir(), 'cmcp-cache-'));
  try {
    await mkdir(join(dir, 'jd'));
    await mkdir(join(dir, 'sf'));
    const old = new Date(Date.now() - 8 * 86400000);
    for (const file of ['old.png', 'jd/old-label.pdf', 'sf/old-half-page.png']) {
      await writeFile(join(dir, file), 'x');
      await utimes(join(dir, file), old, old);
    }
    await writeFile(join(dir, 'new.png'), 'x');
    await writeFile(join(dir, 'jd', 'new-label.pdf'), 'x');
    assert.equal(await purgeLabelCache(dir), 3);
    assert.deepEqual((await readdir(dir)).sort(), ['jd', 'new.png', 'sf']);
    assert.deepEqual(await readdir(join(dir, 'jd')), ['new-label.pdf']);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

async function sfShop(pages = sfSlipPages(SF)) {
  const relay = new FakeRelay();
  const shop = await makeShop({relay, fetchImpl: async () => sfLabelResponse(pages)(), config: {printer: {name: 'Desk', paperMode: 'half_a4'}}});
  await mkdir(shop.dataDir, {recursive: true});
  await trustSfGrid(shop.dataDir, pages);
  return shop;
}

test('SF half-page: real render, verify and spool, with private canonical cache files', async t => {
  if (!(await hasPython(['PIL']))) return t.skip('python3 Pillow not installed');
  const shop = await sfShop();
  const cups = fakeCups();
  const printer = createHalfPagePrinter({dataDir: shop.dataDir, engine: shop.engine, execImpl: cups.execImpl, wsl: false});
  try {
    await assert.rejects(printer.print({carrier: 'sf', waybillNo: '../x'}), {code: 'invalid_waybill'});
    assert.equal(await printer.ready(), true);
    const result = await printer.print({
      carrier: 'sf', waybillNo: SF, appointmentNo: 'APPT0001', items: [{name: '手沖咖啡濾杯禮盒', qty: 1}],
      recipient: {name: '陳大文', phone: '91234567', district: '觀塘', address: '觀塘道 1 號'},
    });
    assert.equal(result.printed, true);
    assert.equal(result.printer, 'Desk');
    assert.equal(result.printerJobId, 'Desk-7');
    const cache = runtimePaths(shop.dataDir).labelCacheSfDir;
    assert.equal(JSON.stringify(result).includes(cache), false, 'no local paths in the result');
    const sheet = join(cache, `${SF}-half-page.png`);
    assert.deepEqual(cups.lpCalls(), [['-d', 'Desk', '-o', 'media=A4', '-o', 'fit-to-page', '-o', 'sides=one-sided', '-n', '1', sheet]]);
    const files = (await readdir(cache)).sort();
    assert.deepEqual(files, [`${SF}-half-page.png`, `${SF}-label.png`, `${SF}-packing.json`, `${SF}-pages.json`]);
    if (process.platform !== 'win32') {
      for (const f of files) assert.equal((await stat(join(cache, f))).mode & 0o777, 0o600, f);
    }
    const bytes = await readFile(sheet);
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [2970, 2100]);
    const marks = pngTextChunks(bytes);
    assert.equal(marks['CourierMCP-HalfPage'], 'v1');
    assert.deepEqual(JSON.parse(marks['CourierMCP-Slip']), {class: 'sf-cloud-print', courier: 'sf', id: SF});
    const entry = await new PrintJournal(shop.dataDir).get(SF);
    assert.deepEqual([entry.state, entry.printerJobId, entry.backend], ['printed', 'Desk-7', 'cups']);

    await assert.rejects(printer.print({carrier: 'sf', waybillNo: SF, appointmentNo: 'APPT0001'}), {code: 'already_printed'});
    assert.equal(cups.lpCalls().length, 1);
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});

test('SF pages that are not a platform slip never render a sheet (label_not_platform)', async t => {
  if (!(await hasPython(['PIL']))) return t.skip('python3 Pillow not installed');
  const pages = sfSlipPages(SF);
  const shop = await sfShop(pages);
  // Same waybill, different grid: not the trusted SF table.
  const forged = sfSlipPages(SF);
  forged[0].items[0].width = 90;
  shop.engine.fetchImpl = async () => sfLabelResponse(forged)();
  const cups = fakeCups();
  const printer = createHalfPagePrinter({dataDir: shop.dataDir, engine: shop.engine, execImpl: cups.execImpl, wsl: false});
  try {
    assert.deepEqual(await printer.print({carrier: 'sf', waybillNo: SF, appointmentNo: 'APPT0001'}), {printed: false, reason: 'label_not_platform'});
    assert.equal(cups.lpCalls().length, 0);
    assert.equal(await new PrintJournal(shop.dataDir).get(SF), null);
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});

test('labelPreview -> labelPrint: single-use printPreviewId, truncated_ack_required fail-closed', async t => {
  if (!(await hasPython(['PIL']))) return t.skip('python3 Pillow not installed');
  const shop = await sfShop();
  const cups = fakeCups();
  const printer = createHalfPagePrinter({dataDir: shop.dataDir, engine: shop.engine, execImpl: cups.execImpl, wsl: false});
  const items = Array.from({length: 40}, (_, i) => ({name: `咖啡豆 第${i + 1}款`, qty: 1}));
  const recipient = {name: '陳大文', phone: '91234567', district: '觀塘', address: '觀塘道 1 號'};
  try {
    // Unattended printing never prints a truncated slip.
    const auto = await printer.print({carrier: 'sf', waybillNo: SF, appointmentNo: 'APPT0001', items, recipient});
    assert.equal(auto.printed, false);
    assert.equal(auto.reason, 'truncated_ack_required');
    assert.ok(auto.textLinesOmitted > 0);
    assert.equal(cups.lpCalls().length, 0);

    const preview = await printer.labelPreview({carrier: 'sf', waybillNo: SF, appointmentNo: 'APPT0001', items, recipient});
    assert.equal(preview.state, 'label_preview');
    assert.equal(preview.textFit, 'truncated');
    assert.equal(preview.textPt, 11);
    assert.equal(preview.note, `+未印 ${preview.textLinesOmitted} 行`);
    await assert.rejects(printer.labelPrint({printPreviewId: preview.printPreviewId}), {code: 'truncated_ack_required'});
    await assert.rejects(printer.labelPrint({printPreviewId: preview.printPreviewId, acknowledgeTruncatedLines: preview.textLinesOmitted - 1}), {code: 'truncated_ack_required'});
    assert.equal(cups.lpCalls().length, 0);

    const printed = await printer.labelPrint({printPreviewId: preview.printPreviewId, acknowledgeTruncatedLines: preview.textLinesOmitted});
    assert.equal(printed.printed, true);
    assert.equal(printed.sheetSha256, preview.sheetSha256);
    await assert.rejects(printer.labelPrint({printPreviewId: preview.printPreviewId, acknowledgeTruncatedLines: preview.textLinesOmitted, allowReprint: true}), {code: 'print_preview_used'});
    assert.equal(cups.lpCalls().length, 1);
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});

test('a sheet edited after preview is print_preview_tampered and never spooled', async t => {
  if (!(await hasPython(['PIL']))) return t.skip('python3 Pillow not installed');
  const shop = await sfShop();
  const cups = fakeCups();
  const printer = createHalfPagePrinter({dataDir: shop.dataDir, engine: shop.engine, execImpl: cups.execImpl, wsl: false});
  try {
    const preview = await printer.labelPreview({carrier: 'sf', waybillNo: SF, appointmentNo: 'APPT0001', items: ['Beans']});
    const sheet = preview.sheet;
    const bytes = await readFile(sheet);
    bytes[bytes.length - 20] ^= 0xff;
    await writeFile(sheet, bytes);
    await assert.rejects(printer.labelPrint({printPreviewId: preview.printPreviewId}), {code: 'print_preview_tampered', notSent: true});
    assert.equal(cups.lpCalls().length, 0);
    assert.equal(await new PrintJournal(shop.dataDir).get(SF), null);
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});

test('JD half-page: portal PDF in label-cache/jd, fit-half render, verified and spooled', async t => {
  if (!(await hasPdfRaster())) return t.skip('pypdf or a PDF rasterizer is not installed');
  const shop = await makeShop({config: {printer: {name: 'Desk', paperMode: 'half_a4'}}});
  const fetched = [];
  const jdPortal = {
    async fetchLabel({waybillNo, freshLabel}) {
      fetched.push({waybillNo, freshLabel});
      const file = join(runtimePaths(shop.dataDir).labelCacheJdDir, `${waybillNo}-label.pdf`);
      await mkdir(join(file, '..'), {recursive: true});
      await writeFile(file, jdPortalPdf(waybillNo), {mode: 0o600});
      return {state: 'label_ready', waybillNo, file, labelSource: freshLabel === false ? 'reused' : 'portal'};
    },
  };
  const cups = fakeCups();
  const printer = createHalfPagePrinter({dataDir: shop.dataDir, engine: shop.engine, execImpl: cups.execImpl, wsl: false, jdPortal});
  try {
    const preview = await printer.labelPreview({carrier: 'jd', waybillNo: JD, items: ['咖啡豆 × 1'], freshLabel: false});
    assert.equal(preview.carrier, 'jd');
    assert.equal(preview.labelSource, 'reused');
    assert.deepEqual(fetched, [{waybillNo: JD, freshLabel: false}]);
    const result = await printer.labelPrint({printPreviewId: preview.printPreviewId});
    assert.equal(result.printed, true);
    const cache = runtimePaths(shop.dataDir).labelCacheJdDir;
    assert.deepEqual((await readdir(cache)).sort(), [`${JD}-half-page.png`, `${JD}-label.pdf`, `${JD}-packing.json`]);
    assert.deepEqual(JSON.parse(pngTextChunks(await readFile(join(cache, `${JD}-half-page.png`)))['CourierMCP-Slip']), {class: 'jd-portal-pdf', courier: 'jd', id: JD});
    // Unattended JD printing reuses the cached label and refuses a second sheet.
    await assert.rejects(printer.print({carrier: 'jd', waybillNo: JD}), {code: 'already_printed'});
    assert.equal(fetched.length, 1, 'a journaled waybill never triggers another portal fetch');
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});

test('JD portal stop codes surface as printed:false with the stop reason', async () => {
  const shop = await makeShop({config: {printer: {name: 'Desk', paperMode: 'half_a4'}}});
  const jdPortal = {async fetchLabel() { throw Object.assign(new Error('portal_login_required'), {code: 'portal_login_required', notSent: true}); }};
  const cups = fakeCups();
  const printer = createHalfPagePrinter({dataDir: shop.dataDir, engine: shop.engine, execImpl: cups.execImpl, wsl: false, jdPortal});
  try {
    assert.deepEqual(await printer.print({carrier: 'jd', waybillNo: JD}), {printed: false, reason: 'portal_login_required'});
    assert.deepEqual(await printer.print({carrier: 'jd', waybillNo: 'SF1688000001'}), {printed: false, reason: 'invalid_waybill'});
    assert.equal(cups.lpCalls().length, 0);
  } finally {
    await rm(shop.dataDir, {recursive: true, force: true});
  }
});
