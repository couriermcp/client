import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProductsStore} from '../src/core/products-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {handleMcpJsonRpc} from '../src/adapters/mcp/protocol.mjs';
import {runtimePaths} from '../src/core/paths.mjs';

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-products-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

test('products.json uses rev/baseRev optimistic concurrency and 0600 files', () => withDir(async dir => {
  const store = new ProductsStore(dir);
  assert.deepEqual((await store.list()).items, []);
  const saved = await store.save({baseRev: 0, items: [{name: ' 手沖咖啡濾杯禮盒 ', defaultWeightKg: 0.8, priceHkd: 288}]});
  assert.equal(saved.rev, 1);
  assert.equal(saved.items[0].name, '手沖咖啡濾杯禮盒');
  assert.equal(saved.items[0].weightGrams, 800);
  assert.equal(saved.items[0].defaultWeightKg, 0.8);
  assert.match(saved.items[0].id, /^p_/);
  if (process.platform !== 'win32') assert.equal((await stat(store.file)).mode & 0o777, 0o600);

  await assert.rejects(store.save({baseRev: 0, items: []}), err => err.code === 'catalog_conflict' && err.current.rev === 1 && err.current.items.length === 1);
  const second = await store.save({baseRev: 1, items: [...saved.items, {name: '不鏽鋼保溫杯', weightGrams: 450}]});
  assert.equal(second.rev, 2);
  assert.equal((await store.list()).items.length, 2);
}));

test('product validation rejects bad names, weights, ids and duplicates', () => withDir(async dir => {
  const store = new ProductsStore(dir);
  for (const items of [[{name: ''}], [{name: 'x'.repeat(61)}], [{name: 'a', weightGrams: 1.5}], [{name: 'a', id: 'bad id'}], [{name: 'a', id: 'p1'}, {name: 'b', id: 'p1'}], 'nope']) {
    await assert.rejects(store.save({baseRev: 0, items}), {code: 'validation_error'});
  }
  await assert.rejects(store.save({baseRev: -1, items: []}), {code: 'validation_error'});
}));

test('catalog writes take a separate lock, so a booking holding `state` never blocks them', () => withDir(async dir => {
  const store = new ProductsStore(dir);
  const {locksDir} = runtimePaths(dir);
  await mkdir(join(locksDir, 'state.lock'), {recursive: true});
  assert.equal((await store.save({baseRev: 0, items: [{name: '掛耳咖啡 10 包裝'}]})).rev, 1);
}));

test('add/remove helpers bump rev', () => withDir(async dir => {
  const store = new ProductsStore(dir);
  const added = await store.add({name: 'A', id: 'pa'});
  assert.equal(added.rev, 1);
  assert.equal((await store.remove('pa')).items.length, 0);
  await assert.rejects(store.remove('missing'), {code: 'not_found'});
}));

test('MCP exposes couriermcp_products_list/save (and no pairing tool)', () => withDir(async dir => {
  const engine = new CourierEngine({dataDir: dir, config: {...createDefaultConfig(), apiKey: 'cmcp_live_x'}});
  const list = await handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: 1, method: 'tools/list'});
  const names = list.result.tools.map(t => t.name);
  assert.ok(names.includes('couriermcp_products_list'));
  assert.ok(names.includes('couriermcp_products_save'));
  assert.equal(names.some(n => /pair/.test(n)), false, 'pairing secrets are never reachable over MCP');

  const saved = await handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'couriermcp_products_save', arguments: {baseRev: 0, items: [{name: '不鏽鋼保溫杯'}]}}});
  assert.equal(saved.result.structuredContent.rev, 1);
  const conflict = await handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'couriermcp_products_save', arguments: {baseRev: 0, items: []}}});
  assert.equal(conflict.result.isError, true);
  assert.equal(conflict.result.structuredContent.code, 'catalog_conflict');
  assert.equal(conflict.result.structuredContent.current.rev, 1);
  const listed = await handleMcpJsonRpc(engine, {jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'couriermcp_products_list', arguments: {}}});
  assert.equal(listed.result.structuredContent.items[0].name, '不鏽鋼保溫杯');
}));
