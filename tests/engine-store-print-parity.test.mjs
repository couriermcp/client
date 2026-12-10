import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {LocalSafetyStore, jobKey, recoverInterruptedJobs} from '../src/core/store.mjs';
import {isPdf, readCachedLabel} from '../src/carriers/jd-portal.mjs';
import {createHalfPagePrinter} from '../src/print/pipeline.mjs';
import {markedSheet} from '../tests/print-fixtures.mjs';
import {sha256Hex} from '../src/print/paper-guard.mjs';

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {'content-type': 'application/json'},
});

function makeEngine(dir, {workerFetchImpl, fetchImpl = async () => { throw new Error('net_err'); }, config = {}, jdWeb = null, jdPortal = null, printer = null} = {}) {
  return new CourierEngine({
    dataDir: dir,
    config: {
      ...createDefaultConfig(),
      apiUrl: 'http://worker.local',
      apiKey: 'cmcp_live_test',
      sender: {name: 'Shop Owner', phone: '91234567', address: 'Kwun Tong Rd 1', district: '觀塘區'},
      sf: {monthlyAccount: '8520001234', defaultPayWay: 'monthly'},
      jd: {monthlyAccount: '0201234567', defaultPayMethod: 'sender'},
      ...config,
    },
    workerFetchImpl,
    fetchImpl,
    jdWeb,
    jdPortal,
    printer,
  });
}

test('store: HMAC confirm-secret (0600) detects preview tampering, supports idempotent commit/cancel replay, and recovers interrupted drafts & cancels', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-store-parity-'));
  try {
    const store = new LocalSafetyStore(dir);
    const draft = await store.createPreview('draft', {carrier: 'sf', reference: 'REF-HMAC', amount: 36});
    const secretStat = await stat(join(dir, 'confirm-secret'));
    if (process.platform !== 'win32') assert.equal(secretStat.mode & 0o777, 0o600);
    assert.ok(draft.mac && draft.digest);
    assert.equal(draft.state, 'previewed');

    // Tamper with payload on disk -> preview_tampered
    const file = join(store.paths.previewsDir, `${draft.id}.json`);
    const raw = JSON.parse(await readFile(file, 'utf8'));
    raw.payload.amount = 1;
    await writeFile(file, JSON.stringify(raw, null, 2));
    await assert.rejects(() => store.getPreview(draft.id), {code: 'preview_tampered'});
    await assert.rejects(() => store.beginPreview(draft.id, 'draft'), {code: 'preview_tampered'});

    // Clean draft lifecycle: previewed -> preparing -> submitting -> committed -> idempotent replay
    const d2 = await store.createPreview('draft', {carrier: 'sf', reference: 'REF-IDEMP'});
    const b1 = await store.beginPreview(d2.id, 'draft');
    assert.equal(b1.replayed, false);
    assert.equal(b1.record.state, 'preparing');
    await store.transitionPreview(d2.id, 'submitting');
    const committedResult = {result: {state: 'created', waybillNo: 'SF1688000011'}};
    await store.completePreview(d2.id, 'committed', committedResult);
    const replay = await store.beginPreview(d2.id, 'draft');
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.commitResult, committedResult);

    // Interrupted draft (preparing/submitting) & cancel (committing) recovered by recoverInterruptedJobs
    const stuckDraft = await store.createPreview('draft', {carrier: 'sf', reference: 'REF-STUCK'});
    await store.beginPreview(stuckDraft.id, 'draft');
    await store.transitionPreview(stuckDraft.id, 'submitting');

    const stuckCancel = await store.createPreview('cancel', {carrier: 'sf', waybillNo: 'SF1688000099'});
    await store.beginPreview(stuckCancel.id, 'cancel');

    const recovered = await recoverInterruptedJobs(dir);
    assert.equal(recovered.previews.length, 2);
    assert.equal((await store.getPreview(stuckDraft.id)).state, 'book_uncertain');
    assert.equal((await store.getPreview(stuckCancel.id)).state, 'cancel_unverified');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('engine: SF auto-mints SF-AUTO-* reference with book_uncertain protection, handles created_waybill_pending, idempotent commit/cancel replay, and draft aliases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-eng-sf-'));
  let commitCalls = 0;
  let cancelCalls = 0;
  let commitMode = 'pending';
  const prepareSeen = [];

  const engine = makeEngine(dir, {
    workerFetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(init.body) : {};
      if (path === '/v1/sf/door/prepare') {
        prepareSeen.push(body.shipment);
        return json({ok: true, action: 'done', result: {quote: {amountHkd: 36}}, commitToken: 'ct_sf'});
      }
      if (path === '/v1/sf/door/commit') {
        commitCalls += 1;
        if (commitMode === 'pending') {
          return json({ok: true, action: 'done', result: {state: 'created', appointmentNo: 'APPT-PEND-1'}});
        }
        if (commitMode === 'uncertain') {
          return json({
            ok: true,
            action: 'http_request',
            stepToken: 'st_1',
            request: {id: 'r1', carrier: 'sf', authChannel: 'sf.website', method: 'POST', url: 'https://carrier.example.test/book', headers: {}, body: '{}'},
          });
        }
        return json({ok: true, action: 'done', result: {state: 'created', waybillNo: 'SF1688000055', appointmentNo: 'APPT-55'}});
      }
      if (path === '/v1/sf/door/cancel') {
        cancelCalls += 1;
        return json({ok: true, action: 'done', result: {state: 'cancelled_verified', cancelled: true}});
      }
      return json({ok: false}, 404);
    },
  });

  try {
    // 1. Draft without reference auto-mints SF-AUTO-*, accepts recipient.mobile & Chinese payMethod
    const d1 = await engine.draftShipment({
      carrier: 'sf',
      payMethod: '到付',
      recipient: {name: 'Chan', mobile: '91234567', address: 'Central 1'},
    });
    assert.match(d1.reference, /^SF-AUTO-/);
    assert.equal(prepareSeen[0].recipient.phone, '91234567');
    assert.equal(prepareSeen[0].payMethod, 'receiver');

    // 2. Commit with appointmentNo only -> created_waybill_pending + next track action
    const c1 = await engine.commitShipment({draftId: d1.draftId});
    assert.equal(c1.result.state, 'created_waybill_pending');
    assert.equal(c1.result.appointmentNo, 'APPT-PEND-1');
    assert.deepEqual(c1.result.next, {
      tool: 'couriermcp_shipment_track',
      args: {carrier: 'sf', appointmentNo: 'APPT-PEND-1', lookupKind: 'order'},
    });
    assert.equal((await engine.safety.getJob('sf', d1.reference)).state, 'created_waybill_pending');

    // 3. Idempotent commit replay returns cached result without re-calling Worker
    const c1Replay = await engine.commitShipment({draftId: d1.draftId});
    assert.equal(c1Replay.replayed, true);
    assert.equal(c1Replay.result.state, 'created_waybill_pending');
    assert.equal(commitCalls, 1);

    // 4. Auto-minted SF ref still gets book_uncertain lock on carrier failure
    commitMode = 'uncertain';
    const d2 = await engine.draftShipment({
      carrier: 'sf',
      paymentWayCode: '4',
      recipient: {name: 'Wong', phone: '61234567', address: 'Shatin 2'},
    });
    assert.match(d2.reference, /^SF-AUTO-/);
    assert.equal(prepareSeen[1].payMethod, 'monthly');
    await assert.rejects(() => engine.commitShipment({draftId: d2.draftId}), err => err.carrierContacted === true);
    assert.equal((await engine.safety.getJob('sf', d2.reference)).state, 'book_uncertain');

    // 5. Idempotent cancel replay
    commitMode = 'ok';
    const d3 = await engine.draftShipment({carrier: 'sf', reference: 'REF-CNL', recipient: {name: 'Lee', phone: '98887777', address: 'Mong Kok'}});
    await engine.commitShipment({draftId: d3.draftId});
    const cp = await engine.previewCancel({carrier: 'sf', waybillNo: 'SF1688000055'});
    const cc1 = await engine.commitCancel({cancelPreviewId: cp.cancelPreviewId});
    assert.equal(cc1.result.state, 'cancelled_verified');
    const cc2 = await engine.commitCancel({cancelPreviewId: cp.cancelPreviewId});
    assert.equal(cc2.replayed, true);
    assert.equal(cc2.result.state, 'cancelled_verified');
    assert.equal(cancelCalls, 1);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('engine: cancel_target_mismatch, jd.monthly_check, authStatus carrier filter, live listShipments & jobKey trackShipment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-eng-misc-'));
  const calls = [];
  let jdListMode = 'app';

  const engine = makeEngine(dir, {
    workerFetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(init.body) : {};
      calls.push({path, body});
      if (path === '/v1/jd/app/monthly-check') {
        return json({ok: true, action: 'done', result: {state: 'monthly_account_ok', bookChannel: 'app', monthlyAccount: body.monthlyAccount}});
      }
      if (path === '/v1/jd/app/list') {
        if (jdListMode === 'unavailable') {
          return json({ok: true, action: 'done', result: {state: 'list_unavailable'}});
        }
        return json({ok: true, action: 'done', result: {state: 'sent', channel: 'app', page: body.page, total: 1, deliveries: [{waybillNo: 'JD1000000001'}]}});
      }
      if (path === '/v1/jd/app/track') {
        return json({ok: true, action: 'done', result: {state: 'ok', operation: body.operation, waybillNo: body.waybillNo}});
      }
      return json({ok: false}, 404);
    },
    jdWeb: {
      async list(page) {
        return {state: 'ok', channel: 'jd.web_send', page, total: 1, rows: [{waybillNo: 'JD2000000002'}]};
      },
      async track(code) {
        return {state: 'ok', found: true, channel: 'jd.web_send', waybillNo: code};
      },
    },
  });

  try {
    // Save a local SF job and test cancel_target_mismatch
    await engine.safety.saveJob('sf', 'REF-MISMATCH', {state: 'created', waybillNo: 'SF1688111111', appointmentNo: 'APPT-111'});
    const key = jobKey('sf', 'REF-MISMATCH');
    await assert.rejects(
      () => engine.previewCancel({carrier: 'sf', jobKey: key, waybillNo: 'SF9999999999'}),
      {code: 'cancel_target_mismatch'},
    );
    await assert.rejects(
      () => engine.previewCancel({carrier: 'sf', jobKey: key, appointmentNo: 'APPT-WRONG'}),
      {code: 'cancel_target_mismatch'},
    );
    await assert.rejects(
      () => engine.previewCancel({carrier: 'jd', jobKey: key}),
      {code: 'cancel_target_mismatch'},
    );
    const validCancel = await engine.previewCancel({carrier: 'sf', jobKey: key});
    assert.equal(validCancel.waybillNo, 'SF1688111111');
    assert.equal(validCancel.appointmentNo, 'APPT-111');

    // jd.monthly_check via authRenew
    const monthly = await engine.authRenew({channel: 'jd.monthly_check'});
    assert.equal(monthly.state, 'monthly_account_ok');
    assert.equal(monthly.bookChannel, 'app');
    assert.equal(monthly.monthlyAccount, '0201234567');

    // authStatus carrier filter
    const sfOnly = await engine.authStatus({carrier: 'sf'});
    assert.deepEqual(Object.keys(sfOnly.channels).sort(), ['sf.app', 'sf.website']);
    const jdOnly = await engine.authStatus({courier: 'jd'});
    assert.deepEqual(Object.keys(jdOnly.channels).sort(), ['jd.app', 'jd.portal', 'jd.web_send']);

    // Live JD list (app -> web fallback) & trackShipment with lookupKind: 'detail' + jobKey
    const jdAppList = await engine.listShipments({carrier: 'jd', page: 1});
    assert.equal(jdAppList.channel, 'app');
    assert.equal(jdAppList.deliveries[0].waybillNo, 'JD1000000001');

    jdListMode = 'unavailable';
    const jdWebFallback = await engine.listShipments({carrier: 'jd', channel: 'auto', page: 2});
    assert.equal(jdWebFallback.channel, 'web');
    assert.equal(jdWebFallback.deliveries[0].waybillNo, 'JD2000000002');

    await engine.safety.saveJob('jd', 'REF-JD-TRK', {state: 'created', waybillNo: 'JD1000000009', channel: 'jd.app'});
    const jdKey = jobKey('jd', 'REF-JD-TRK');
    const detailTrack = await engine.trackShipment({carrier: 'jd', jobKey: jdKey, lookupKind: 'detail'});
    assert.equal(detailTrack.result.operation, 'detail');
    assert.equal(detailTrack.result.waybillNo, 'JD1000000009');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('jd-portal: isPdf rejects truncated PDFs missing %%EOF trailer and accepts complete PDFs', async () => {
  const truncated = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n');
  const complete = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
  const paddedTail = Buffer.concat([Buffer.from('%PDF-1.4\n%%EOF\n'), Buffer.alloc(1200, 0x20)]);

  assert.equal(isPdf(truncated), false);
  assert.equal(isPdf(complete), true);
  assert.equal(isPdf(paddedTail), false, '%%EOF must appear in the last 1024 bytes');
  assert.equal(isPdf(Buffer.from('not a pdf %%EOF')), false);

  const dir = await mkdtemp(join(tmpdir(), 'cmcp-pdf-'));
  try {
    const file = join(dir, 'trunc.pdf');
    await writeFile(file, truncated);
    assert.equal(await readCachedLabel(file), null);
    await writeFile(file, complete);
    assert.deepEqual(await readCachedLabel(file), complete);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('pipeline: isolated preview paths per printPreviewId, packingListText --text forwarding, pre-send failure preserves printPreviewId, and idempotent replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-pipe-parity-'));
  const SF = 'SF1688000077';
  const rendererCalls = [];
  let printerAvailable = false;
  let lpCount = 0;

  const sheetA = markedSheet({PreviewTag: 'A'});
  const sheetB = markedSheet({PreviewTag: 'B'});
  let renderSeq = 0;

  const execImpl = async (cmd, args) => {
    if (cmd === 'lpstat') {
      if (!printerAvailable) throw Object.assign(new Error('lpstat: no destination'), {code: 1});
      if (args[0] === '-d') return {stdout: 'system default destination: Desk\n'};
      return {stdout: lpCount ? `Desk-${lpCount} owner 1024 Thu\n` : ''};
    }
    if (cmd === 'lp') {
      lpCount += 1;
      return {stdout: `request id is Desk-${lpCount} (1 file(s))\n`};
    }
    // Mock python3 renderer & thumbnailer
    if (args[0] === '-c') {
      // Thumbnailer call
      if (String(args[1] || '').includes('thumbnail_too_large')) {
        return {stdout: Buffer.from('FAKE_THUMB_PNG').toString('base64')};
      }
      return {stdout: ''};
    }
    rendererCalls.push(args);
    if (args.includes('--render-pages')) {
      const outPath = args[args.indexOf('--out') + 1];
      await mkdir(dirname(outPath), {recursive: true});
      await writeFile(outPath, Buffer.from('LABEL_PNG'));
      return {stdout: JSON.stringify({ok: true})};
    }
    const outPath = args[args.indexOf('--out') + 1];
    renderSeq += 1;
    const pngBytes = renderSeq === 1 ? sheetA : sheetB;
    await mkdir(dirname(outPath), {recursive: true});
    await writeFile(outPath, pngBytes);
    return {
      stdout: JSON.stringify({
        ok: true,
        waybillNo: SF,
        sheetSha256: sha256Hex(pngBytes),
        textFit: 'full',
        textPt: 12,
        textLinesOmitted: 0,
      }),
    };
  };

  const engine = makeEngine(dir, {
    config: {printer: {name: null, paperMode: 'half_a4'}},
  });
  engine.fetchSfLabel = async () => ({state: 'label_ready', waybillNo: SF, pages: [{page: {width: 100, height: 125}, items: []}]});

  const printer = createHalfPagePrinter({
    dataDir: dir,
    engine,
    execImpl,
    wsl: false,
    python: 'python3',
    verifySlip: async () => ({verified: true, waybillNo: SF}),
  });

  try {
    // 1. First preview with packingListText forwarded via --text + thumbnail returned
    const p1 = await printer.labelPreview({
      carrier: 'sf',
      waybillNo: SF,
      packingListText: 'Line 1: Coffee\nLine 2: Filter',
      includeThumbnail: true,
    });
    assert.ok(p1.sheet.includes('print-previews'), 'preview sheet must be isolated under print-previews');
    assert.equal(p1.thumbnailMimeType, 'image/png');
    assert.equal(p1.thumbnailBytes, Buffer.from('FAKE_THUMB_PNG').length);
    const composeCall = rendererCalls.find(a => a.includes('--carrier'));
    assert.ok(composeCall.includes('--text'));
    assert.equal(composeCall[composeCall.indexOf('--text') + 1], 'Line 1: Coffee\nLine 2: Filter');
    assert.equal(composeCall.includes('--packing'), false);

    // 2. Second preview for the SAME waybill has a distinct isolated path and does NOT overwrite p1's sheetSha256
    const p2 = await printer.labelPreview({
      carrier: 'sf',
      waybillNo: SF,
      packingListText: 'Different packing list',
      includeThumbnail: false,
    });
    assert.notEqual(p2.sheet, p1.sheet);
    assert.notEqual(p2.sheetSha256, p1.sheetSha256);
    assert.equal(p2.thumbnailOmittedReason, 'disabled');
    assert.equal(sha256Hex(await readFile(p1.sheet)), p1.sheetSha256, 'p1 sheet bytes preserved untouched');

    // 3. Pre-send failure (no_printer) MUST NOT consume p1's printPreviewId
    await assert.rejects(() => printer.labelPrint({printPreviewId: p1.printPreviewId}), {code: 'no_printer', notSent: true});

    // 4. Fix printer -> retry SAME p1.printPreviewId succeeds!
    printerAvailable = true;
    const printed = await printer.labelPrint({printPreviewId: p1.printPreviewId});
    assert.equal(printed.printed, true);
    assert.equal(printed.sheetSha256, p1.sheetSha256);
    assert.equal(lpCount, 1);

    // 5. Idempotent replay of p1.printPreviewId returns cached result without re-spooling
    const replayed = await printer.labelPrint({printPreviewId: p1.printPreviewId});
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.printerJobId, printed.printerJobId);
    assert.equal(lpCount, 1);

    // 6. With allowReprint: true on an already-used preview, refuses print_preview_used
    await assert.rejects(() => printer.labelPrint({printPreviewId: p1.printPreviewId, allowReprint: true}), {code: 'print_preview_used'});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('batchCommit: failFast stops on first failure, JD web preflight halts JD web items on WEB_PAGE_STOPS, and returns printSpooledCount/printFailedCount', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-batch-parity-'));
  let commits = 0;
  const engine = makeEngine(dir, {
    workerFetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/prepare')) return json({ok: true, action: 'done', result: {quote: {amountHkd: 30}}, commitToken: 'ct'});
      if (path.endsWith('/commit')) {
        commits += 1;
        if (commits === 2) return json({ok: false, error: {code: 'rate_limited', message: 'busy'}}, 429);
        return json({ok: true, action: 'done', result: {waybillNo: `SF1688000${String(100 + commits)}`, appointmentNo: `A${commits}`}});
      }
      return json({ok: false}, 404);
    },
    printer: {
      async labelPreview(job) {
        return {
          state: 'label_preview',
          printPreviewId: `pp1.${job.waybillNo}`,
          waybillNo: job.waybillNo,
          carrier: job.carrier,
          textFit: job.packingListText === 'TRUNC' ? 'truncated' : 'fit',
          textLinesOmitted: job.packingListText === 'TRUNC' ? 2 : 0,
        };
      },
      async labelPrint({printPreviewId}) {
        return {printed: true, printerJobId: `job-${printPreviewId}`};
      },
    },
  });

  try {
    await engine.batchAdd({carrier: 'sf', reference: 'FF-1', payMethod: 'sender', packingListText: 'Item 1', recipient: {name: 'A', phone: '91234567', address: 'HK 1'}});
    await engine.batchAdd({carrier: 'sf', reference: 'FF-2', payMethod: 'sender', packingListText: 'Item 2', recipient: {name: 'B', phone: '91234567', address: 'HK 2'}});
    await engine.batchAdd({carrier: 'sf', reference: 'FF-3', payMethod: 'sender', packingListText: 'Item 3', recipient: {name: 'C', phone: '91234567', address: 'HK 3'}});
    const rev = await engine.batchReview({printMode: 'paper'});
    const done = await engine.batchCommit({batchReviewId: rev.batchReviewId, failFast: true});

    assert.deepEqual(done.rows.map(r => r.state), ['booked', 'failed_before_send', 'skipped_fail_fast']);
    assert.equal(commits, 2, 'third item was skipped by failFast');
    assert.equal(done.printSpooledCount, 1);
    assert.equal(done.printFailedCount, 0);
    assert.equal(done.printing.spooledCount, 1);
    assert.equal(done.printing.failedCount, 0);

    // Remaining item FF-3 stayed queued; remove FF-2 and add a truncated item to test printFailedCount
    await engine.batchRemove({clearRemovable: true});
    commits = 0;
    await engine.batchAdd({carrier: 'sf', reference: 'PR-1', payMethod: 'sender', packingListText: 'OK', recipient: {name: 'A', phone: '91234567', address: 'HK 1'}});
    await engine.batchAdd({carrier: 'sf', reference: 'PR-2', payMethod: 'sender', packingListText: 'TRUNC', recipient: {name: 'B', phone: '91234567', address: 'HK 2'}});
    // Reset commits so both book cleanly
    commits = 10;
    const rev2 = await engine.batchReview({printMode: 'paper'});
    const done2 = await engine.batchCommit({batchReviewId: rev2.batchReviewId});
    assert.equal(done2.bookedCount, 2);
    assert.equal(done2.printSpooledCount, 1);
    assert.equal(done2.printFailedCount, 1);
    assert.equal(done2.printing.failedCount, 1);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('batchCommit: single JD web preflight halts all JD web items on WEB_PAGE_STOPS before sending', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-batch-jdweb-'));
  let previewCalls = 0;
  let bookCalls = 0;
  let failPreflight = false;

  const engine = makeEngine(dir, {
    jdWeb: {
      async preview() {
        previewCalls += 1;
        if (failPreflight) throw Object.assign(new Error('send_session_expired'), {code: 'send_session_expired', notSent: true});
        return {state: 'dry_fill', books: false, channel: 'jd.web_send'};
      },
      async book() {
        bookCalls += 1;
        return {state: 'created', waybillNo: 'JD0000000001'};
      },
    },
  });

  try {
    await engine.batchAdd({carrier: 'jd', payMethod: 'cash', reference: 'JW-1', weightKg: 1, cargoName: 'Tea', recipient: {name: 'A', phone: '91234567', address: 'HK 1'}});
    await engine.batchAdd({carrier: 'jd', payMethod: 'cash', reference: 'JW-2', weightKg: 1, cargoName: 'Tea', recipient: {name: 'B', phone: '91234567', address: 'HK 2'}});
    const rev = await engine.batchReview({printMode: 'none'});

    // Now simulate session expired before batchCommit
    previewCalls = 0;
    failPreflight = true;
    const done = await engine.batchCommit({batchReviewId: rev.batchReviewId});
    assert.equal(previewCalls, 1, 'single pre-batch JD web preflight');
    assert.equal(bookCalls, 0, 'no JD web booking attempted');
    assert.deepEqual(done.rows.map(r => [r.state, r.reason]), [
      ['failed_before_send', 'send_session_expired'],
      ['failed_before_send', 'send_session_expired'],
    ]);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
