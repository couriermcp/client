import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine, quoteAmountHkd} from '../src/core/engine.mjs';
import {withLocalLock} from '../src/core/locks.mjs';

const json = (data, status = 200) => new Response(JSON.stringify(data), {status});

async function setup({config = {}, commit, prepareQuote = {amountHkd: 36}}) {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-safety-'));
  const engine = new CourierEngine({
    dataDir: dir,
    config: {...createDefaultConfig(), apiUrl: 'http://worker.local', apiKey: 'cmcp_live_x', ...config},
    workerFetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/prepare')) return json({ok: true, action: 'done', result: {quote: prepareQuote}, commitToken: 'ct'});
      return commit(path);
    },
    fetchImpl: async () => { throw new Error('carrier_network_reset'); },
  });
  return {dir, engine};
}

const shipment = reference => ({carrier: 'sf', reference, payMethod: 'sender', recipient: {name: 'A', phone: '91234567', address: 'B'}});

test('a commit refused before any carrier step (e.g. Worker 429) is failed_safe and retryable', async () => {
  let calls = 0;
  const {dir, engine} = await setup({commit: () => (++calls === 1
    ? json({ok: false, error: {code: 'rate_limited', retryable: true}}, 429)
    : json({ok: true, action: 'done', result: {waybillNo: 'SF1'}}))});
  try {
    const draft = await engine.draftShipment(shipment('ref-429'));
    await assert.rejects(engine.commitShipment({draftId: draft.draftId}), err => err.code === 'rate_limited' && err.carrierContacted === false);
    assert.equal((await engine.safety.getJob('sf', 'ref-429')).state, 'failed_safe');
    const retry = await engine.draftShipment(shipment('ref-429'));
    assert.equal((await engine.commitShipment({draftId: retry.draftId})).result.waybillNo, 'SF1');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('a failure after an http_request step reached the carrier is book_uncertain and locked', async () => {
  const {dir, engine} = await setup({commit: () => json({
    ok: true, action: 'http_request', stepToken: 's1',
    request: {id: 'r1', carrier: 'sf', authChannel: 'sf.website', method: 'POST', url: 'https://carrier.mock/book', headers: {}, body: '{}'},
  })});
  try {
    const draft = await engine.draftShipment(shipment('ref-net'));
    await assert.rejects(engine.commitShipment({draftId: draft.draftId}), err => err.carrierContacted === true);
    assert.equal((await engine.safety.getJob('sf', 'ref-net')).state, 'book_uncertain');
    await assert.rejects(engine.draftShipment(shipment('ref-net')), {code: 'book_uncertain_locked'});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('auto mode refuses a draft without a quote instead of counting it as HK$0', async () => {
  const {dir, engine} = await setup({config: {approvalMode: 'auto'}, prepareQuote: null, commit: () => json({ok: true, action: 'done', result: {waybillNo: 'SF2'}})});
  try {
    const draft = await engine.draftShipment(shipment('ref-noquote'));
    await assert.rejects(engine.commitShipment({draftId: draft.draftId, auto: true}), err => err.code === 'approval_required' && /quote/.test(err.message));
    assert.equal((await engine.safety.getPreview(draft.draftId)).status, 'pending', 'preview stays usable for a manual confirm');
    assert.equal((await engine.commitShipment({draftId: draft.draftId})).result.waybillNo, 'SF2');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
  assert.equal(quoteAmountHkd({amountHkd: 0}), 0);
  assert.equal(quoteAmountHkd({amountHkd: 'abc'}), null);
  assert.equal(quoteAmountHkd(undefined), null);
});

test('crash recovery turns interrupted submitting/booking jobs into book_uncertain', async () => {
  const {dir, engine} = await setup({commit: () => json({})});
  try {
    await engine.safety.saveJob('sf', 'ref-crash', {state: 'submitting'});
    await engine.safety.saveJob('sf', 'ref-done', {state: 'created', waybillNo: 'SF3'});
    const recovered = await withLocalLock(dir, 'state', () => engine.safety.recoverInterruptedJobs());
    assert.deepEqual(recovered.map(j => j.reference), ['ref-crash']);
    assert.equal((await engine.safety.getJob('sf', 'ref-crash')).state, 'book_uncertain');
    assert.equal((await engine.safety.getJob('sf', 'ref-done')).state, 'created');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
