import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BATCH_REVIEW_TTL_MS, MAX_BATCH_ITEMS, queueHash} from '../src/core/batch-store.mjs';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';

const json = (data, status = 200) => new Response(JSON.stringify(data), {status, headers: {'content-type': 'application/json'}});

/** Fake Worker: numbered quotes and waybills; chosen commits fail safely or reach a carrier that never answers. */
function fakeWorker({quotes = [], safeFailAt = [], uncertainAt = []} = {}) {
  const state = {calls: [], prepares: 0, commits: 0};
  state.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    state.calls.push({path, body});
    if (path === '/v1/sf/door/prepare' || path === '/v1/jd/app/prepare') {
      const amountHkd = quotes[state.prepares] ?? 36;
      state.prepares++;
      return json({ok: true, action: 'done', result: {quote: {amountHkd}, summary: {}}, commitToken: `tok_${state.prepares}`});
    }
    if (path === '/v1/sf/door/commit' || path === '/v1/jd/app/commit') {
      if (body.stepToken) return json({ok: false, error: {code: 'carrier_unreachable', message: 'no answer'}}, 502);
      state.commits++;
      const n = state.commits;
      if (safeFailAt.includes(n)) return json({ok: false, error: {code: 'rate_limited', message: 'slow down'}}, 429);
      if (uncertainAt.includes(n)) {
        return json({ok: true, action: 'http_request', stepToken: `st_${n}`, request: {id: 'book', method: 'POST', url: 'https://carrier.example.test/book', headers: {}, body: '{}'}});
      }
      const prefix = path.startsWith('/v1/jd') ? 'JDV' : 'SF';
      return json({ok: true, action: 'done', result: {waybillNo: `${prefix}${String(1688000000 + n)}`, appointmentNo: `APPT${n}`}});
    }
    return json({ok: false, error: {code: 'validation_error', message: `unexpected ${path}`}}, 404);
  };
  return state;
}

class FakeLabelPrinter {
  constructor({truncated = []} = {}) {
    this.truncated = new Set(truncated);
    this.previews = [];
    this.prints = [];
  }
  async ready() { return true; }
  async labelPreview(job) {
    this.previews.push(job);
    const cut = this.truncated.has(job.waybillNo);
    return {state: 'label_preview', printPreviewId: `pp1.${job.waybillNo}`, waybillNo: job.waybillNo, carrier: job.carrier, textFit: cut ? 'truncated' : 'fit', textLinesOmitted: cut ? 3 : 0};
  }
  async labelPrint({printPreviewId}) {
    this.prints.push(printPreviewId);
    return {printed: true, printerJobId: `job-${this.prints.length}`};
  }
}

class FakePortal {
  constructor() { this.sessions = []; }
  async fetchLabels({waybillNos, freshLabel}) {
    this.sessions.push({waybillNos: [...waybillNos], freshLabel});
    return {state: 'labels_done', labels: waybillNos.map(waybillNo => ({waybillNo, state: 'label_ready'}))};
  }
}

async function shop({worker = fakeWorker(), printer = new FakeLabelPrinter(), jdPortal = new FakePortal(), config = {}} = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-batch-'));
  const engine = new CourierEngine({
    dataDir,
    config: {...createDefaultConfig(), apiUrl: 'http://127.0.0.1:8787', apiKey: 'cmcp_live_testkey', ...config},
    workerFetchImpl: worker.fetch,
    fetchImpl: async () => { throw Object.assign(new Error('socket hang up'), {code: 'ECONNRESET'}); },
    printer,
    jdPortal,
  });
  return {dataDir, engine, worker, printer, jdPortal};
}

const parcel = (n, extra = {}) => ({
  carrier: 'sf', payMethod: 'sender', reference: `ORD-${n}`, weightKg: 1, cargoName: '咖啡豆',
  recipient: {name: `客人${n}`, phone: '91234567', address: `觀塘道 ${n} 號`, district: 'kwun_tong'}, ...extra,
});

const commits = worker => worker.calls.filter(call => call.path.endsWith('/commit') && !call.body.stepToken).length;

test('add -> review -> commit books every frozen item once; queue file is 0600; review is single-use', async () => {
  const ctx = await shop();
  try {
    await ctx.engine.batchAdd(parcel(1));
    await ctx.engine.batchAdd(parcel(2), {source: 'mcp'});
    const mode = (await stat(ctx.engine.batch.paths.batchQueueFile)).mode & 0o777;
    assert.equal(mode, 0o600);

    const review = await ctx.engine.batchReview({printMode: 'none'});
    assert.equal(review.state, 'batch_review_ready');
    assert.equal(review.itemCount, 2);
    assert.equal(review.totalHkd, 72);
    assert.match(review.batchReviewId, /^br1\./);

    const done = await ctx.engine.batchCommit({batchReviewId: review.batchReviewId});
    assert.equal(done.bookedCount, 2);
    assert.deepEqual(done.rows.map(row => row.waybillNo), ['SF1688000001', 'SF1688000002']);
    assert.equal(commits(ctx.worker), 2);

    const again = await ctx.engine.batchCommit({batchReviewId: review.batchReviewId});
    assert.equal(again.replayed, true);
    assert.equal(commits(ctx.worker), 2, 'replay never re-books');
    assert.equal((await ctx.engine.batchReview()).state, 'batch_empty');
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('batchReviewId is bound to the live queue hash, HMAC-signed and expires after 15 minutes', async () => {
  const ctx = await shop();
  try {
    await ctx.engine.batchAdd(parcel(1));
    const review = await ctx.engine.batchReview();
    await ctx.engine.batchAdd(parcel(2));
    await assert.rejects(ctx.engine.batchCommit({batchReviewId: review.batchReviewId}), {code: 'batch_review_stale'});

    const fresh = await ctx.engine.batchReview();
    const [prefix, body, mac] = fresh.batchReviewId.split('.');
    const forged = JSON.parse(Buffer.from(body, 'base64url').toString());
    forged.totalHkd = 1;
    const tampered = `${prefix}.${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${mac}`;
    await assert.rejects(ctx.engine.batchCommit({batchReviewId: tampered}), {code: 'batch_review_tampered'});
    await assert.rejects(ctx.engine.batchCommit({batchReviewId: 'br1.nope'}), {code: 'batch_review_invalid'});

    ctx.engine.batch.now = () => Date.now() - BATCH_REVIEW_TTL_MS - 1000;
    const old = await ctx.engine.batchReview();
    ctx.engine.batch.now = () => Date.now();
    await assert.rejects(ctx.engine.batchCommit({batchReviewId: old.batchReviewId}), {code: 'batch_review_expired'});
    assert.equal(commits(ctx.worker), 0, 'nothing booked by a rejected review');

    const queue = (await ctx.engine.batch.load()).items;
    assert.equal(fresh.queueHash, queueHash(queue));
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('per-item isolation: an uncertain booking is locked, the others still book', async () => {
  const ctx = await shop({worker: fakeWorker({uncertainAt: [2], safeFailAt: [3]})});
  try {
    for (const n of [1, 2, 3, 4]) await ctx.engine.batchAdd(parcel(n));
    const review = await ctx.engine.batchReview();
    const done = await ctx.engine.batchCommit({batchReviewId: review.batchReviewId});
    assert.deepEqual(done.rows.map(row => row.state), ['booked', 'book_uncertain', 'failed_before_send', 'booked']);
    assert.equal(done.rows[1].outcomeUnknown, true);
    assert.equal(done.uncertainCount, 1);

    const items = (await ctx.engine.batch.load()).items;
    await assert.rejects(ctx.engine.batchRemove({itemId: items[1].itemId}), {code: 'batch_item_protected'});
    await assert.rejects(ctx.engine.batchRemove({itemId: items[0].itemId}), {code: 'batch_item_protected'});
    const cleared = await ctx.engine.batchRemove({clearRemovable: true});
    assert.deepEqual(cleared.removed, [items[2].itemId], 'only the safe failure is removable');
    await assert.rejects(ctx.engine.draftShipment(parcel(2)), err => /uncertain|duplicate/.test(err.code || err.message));
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('remote batch: cumulative remoteLimits pre-check is atomic and releases unused quota', async () => {
  const ctx = await shop({worker: fakeWorker({safeFailAt: [2]}), config: {remoteLimits: {maxDailyParcels: 3, maxDailyHkd: 1500}}});
  try {
    const scope = 'agent:AgentAgent1';
    for (const n of [1, 2, 3, 4]) await ctx.engine.batchAdd(parcel(n), {scope, source: 'remote_mcp'});
    const config = await ctx.engine.getConfig();
    const tooBig = await ctx.engine.batchReview({}, {scope, allowPaper: false});
    await assert.rejects(ctx.engine.batchCommit({batchReviewId: tooBig.batchReviewId}, {scope, remoteLimits: config.remoteLimits}), {code: 'remote_limit_exceeded'});
    assert.equal(commits(ctx.worker), 0, 'whole batch refused before item #1');
    assert.equal((await ctx.engine.safety.readCounter('remote_mcp')).parcels, 0);

    const last = (await ctx.engine.batch.load()).items.at(-1);
    await ctx.engine.batchRemove({itemId: last.itemId}, {scope});
    const review = await ctx.engine.batchReview({}, {scope, allowPaper: false});
    const done = await ctx.engine.batchCommit({batchReviewId: review.batchReviewId}, {scope, remoteLimits: config.remoteLimits});
    assert.deepEqual(done.rows.map(row => row.state), ['booked', 'failed_before_send', 'booked']);
    const usage = await ctx.engine.safety.readCounter('remote_mcp');
    assert.deepEqual([usage.parcels, usage.hkd], [2, 72], 'the safe failure gave its quota back');
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('remote scope: another connection cannot see, remove or commit your items; paper is local-only', async () => {
  const ctx = await shop();
  try {
    const mine = 'agent:AgentAgent1';
    await ctx.engine.batchAdd(parcel(1), {scope: mine});
    const theirs = await ctx.engine.batchReview({}, {scope: 'agent:OtherAgent2', allowPaper: false});
    assert.equal(theirs.state, 'batch_empty');
    const item = (await ctx.engine.batch.load()).items[0];
    await assert.rejects(ctx.engine.batchRemove({itemId: item.itemId}, {scope: 'agent:OtherAgent2'}), {code: 'batch_item_not_found'});
    const review = await ctx.engine.batchReview({}, {scope: mine, allowPaper: false, redact: true});
    assert.equal(review.items[0].recipient.name, '客**');
    await assert.rejects(ctx.engine.batchCommit({batchReviewId: review.batchReviewId}, {scope: 'agent:OtherAgent2'}), {code: 'batch_review_invalid'});
    await assert.rejects(ctx.engine.batchReview({printMode: 'paper'}, {scope: mine, allowPaper: false}), {code: 'print_mode_not_remote'});
    await assert.rejects(ctx.engine.batchReview({printMode: 'poster'}), {code: 'print_mode_invalid'});
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('printMode=paper fails closed on a truncated slip (truncated_ack_required) and prints the rest', async () => {
  const printer = new FakeLabelPrinter({truncated: ['SF1688000001']});
  const ctx = await shop({printer});
  try {
    await ctx.engine.batchAdd(parcel(1));
    await ctx.engine.batchAdd(parcel(2));
    const review = await ctx.engine.batchReview({printMode: 'paper'});
    const done = await ctx.engine.batchCommit({batchReviewId: review.batchReviewId});
    assert.deepEqual(done.rows[0].print, {state: 'not_printed', reason: 'truncated_ack_required', textLinesOmitted: 3});
    assert.equal(done.rows[1].print.state, 'printed');
    assert.deepEqual(printer.prints, ['pp1.SF1688000002'], 'the truncated sheet never reached the printer');
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('JD batch labels come from one portal session and previews reuse that PDF', async () => {
  const ctx = await shop();
  try {
    const jd = n => parcel(n, {carrier: 'jd', payMethod: 'monthly', monthlyAccount: '0201234567'});
    await ctx.engine.batchAdd(jd(1));
    await ctx.engine.batchAdd(jd(2));
    await ctx.engine.batchAdd(parcel(3));
    const review = await ctx.engine.batchReview({printMode: 'preview'});
    const done = await ctx.engine.batchCommit({batchReviewId: review.batchReviewId});
    assert.equal(done.bookedCount, 3);
    assert.equal(ctx.jdPortal.sessions.length, 1);
    assert.deepEqual(ctx.jdPortal.sessions[0], {waybillNos: ['JDV1688000001', 'JDV1688000002'], freshLabel: false});
    assert.deepEqual(ctx.printer.previews.map(job => [job.carrier, job.freshLabel]), [['jd', false], ['jd', false], ['sf', true]]);
    assert.ok(done.rows.every(row => row.print.state === 'previewed'));
    assert.equal(ctx.printer.prints.length, 0, 'preview never prints');
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('an expired draft is re-quoted at commit; a higher quote fails the item before sending', async () => {
  const ctx = await shop({worker: fakeWorker({quotes: [36, 36, 50, 30]})});
  try {
    await ctx.engine.batchAdd(parcel(1));
    await ctx.engine.batchAdd(parcel(2));
    for (const item of (await ctx.engine.batch.load()).items) await ctx.engine.safety.consumePreview(item.draftId, 'draft');
    const review = await ctx.engine.batchReview();
    const done = await ctx.engine.batchCommit({batchReviewId: review.batchReviewId});
    assert.deepEqual(done.rows.map(row => [row.state, row.reason || null]), [['failed_before_send', 'quote_changed'], ['booked', null]]);
    assert.equal(commits(ctx.worker), 1);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('queue guards: duplicate reference and a full queue are refused', async () => {
  const ctx = await shop();
  try {
    await ctx.engine.batchAdd(parcel(1));
    await assert.rejects(ctx.engine.batchAdd(parcel(1)), {code: 'duplicate_batch_reference'});
    const queue = await ctx.engine.batch.load();
    await ctx.engine.batch.mutate(q => {
      for (let i = queue.items.length; i < MAX_BATCH_ITEMS; i++) q.items.push({...queue.items[0], itemId: `itm_fill${i}`, reference: `F${i}`});
    });
    await assert.rejects(ctx.engine.batchAdd(parcel(99)), {code: 'batch_queue_full'});
    const saved = JSON.parse(await readFile(ctx.engine.batch.paths.batchQueueFile, 'utf8'));
    assert.equal(saved.items.length, MAX_BATCH_ITEMS);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});
