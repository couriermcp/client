import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  assertCleanWorkerEgress, egressBlockedResult, inspectHeaders, inspectValue, isForbiddenKey, normalizeKey, stripForbiddenKeys,
} from '../src/core/egress-guard.mjs';

// Same file as the Worker's ingress-guard fixture; both suites must agree on every case.
const fixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'credential-parity.json'), 'utf8'));

test('egress guard matches the shared ingress/egress parity fixture', () => {
  for (const {name, value, blocked} of fixture.bodies) {
    assert.equal(Boolean(inspectValue(value)), blocked, `body: ${name}`);
    if (blocked) assert.throws(() => assertCleanWorkerEgress({body: value}), {code: 'credential_egress_blocked'}, name);
    else assert.equal(assertCleanWorkerEgress({body: value}), true, name);
  }
  for (const {name, value, blocked} of fixture.headers) {
    assert.equal(Boolean(inspectHeaders(value)), blocked, `header: ${name}`);
    assert.equal(Boolean(inspectHeaders(new Headers(value))), blocked, `Headers: ${name}`);
  }
});

test('normalization strips case, "-", "_", "." and spaces plus a leading x', () => {
  assert.equal(normalizeKey('WS-Key'), 'wskey');
  assert.equal(normalizeKey('pt.pin'), 'ptpin');
  for (const key of ['ws_key', 'WS-KEY', 'wsKey', 'x-ws-key', 'X_PT_PIN', 'Pass Code', 'mticket', 'm_ticket']) assert.ok(isForbiddenKey(key), key);
  for (const key of ['waybillNo', 'spin', 'xray', 'stepToken']) assert.equal(isForbiddenKey(key), false, key);
});

test('field paths are reported, deep bodies are refused and canaries match base64 too', () => {
  assert.throws(() => assertCleanWorkerEgress({body: {a: [{b: {pwdt_id: 1}}]}}), err => err.field === '$.a[0].b.pwdt_id');
  let deep = {};
  const root = deep;
  for (let i = 0; i < 60; i++) deep = deep.next = {};
  assert.throws(() => assertCleanWorkerEgress({body: root}), {code: 'credential_egress_blocked'});
  const canary = 'SENTINEL_CANARY_123456';
  assert.throws(() => assertCleanWorkerEgress({body: {x: Buffer.from(canary).toString('base64')}, sessionCanaries: [canary]}), {code: 'credential_egress_blocked'});
  assert.deepEqual(stripForbiddenKeys({ok: 1, xPin: 2, nested: [{Cookie: 3, keep: 4}]}), {ok: 1, nested: [{keep: 4}]});
});

test('egressBlockedResult is itself clean and names only the field', () => {
  const result = egressBlockedResult('$.structuredContent.pt_key');
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'egress_blocked');
  assert.equal(inspectValue(result), null);
});
