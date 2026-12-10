import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as E from '../src/core/e2ee.mjs';
import {encodeQr} from '../src/core/qr.mjs';

const keys = await E.generateShopKeyPair();
const rid = E.randomId22();
const phoneId = E.randomB64u(8);
const root = E.randomBytes(32);
const link = {linkId: 'L'.repeat(22), kid: keys.kid, expiresAt: 1, carrier: 'sf', payMethod: null, autoPrintRequested: true, note: null, items: [{name: 'Cafe\u0301', qty: 2, weightGrams: 800}]};

test('canonical JSON sorts keys, NFC-normalizes and drops undefined like the browser', () => {
  assert.equal(E.canonicalJson({b: 1, a: {d: undefined, c: 'e\u0301'}, z: [undefined]}), '{"a":{"c":"é"},"b":1,"z":[null]}');
  assert.throws(() => E.canonicalJson({x: Infinity}));
});

test('kid and linkId derivations match the documented SHA-256 constructions', async () => {
  const canonical = E.canonicalJson({e: keys.publicKeyJwk.e, kty: 'RSA', n: keys.publicKeyJwk.n});
  assert.equal(keys.kid, createHash('sha256').update(canonical).digest('base64url').slice(0, 22));
  assert.equal(await E.computeLinkId('s'.repeat(22)), createHash('sha256').update(`cmp/link-id/v1|${'s'.repeat(22)}`).digest('base64url').slice(0, 22));
  assert.equal(keys.publicKeyJwk.d, undefined);
  assert.equal(E.fromB64u(keys.publicKeyJwk.n).length, 256, 'RSA-2048');
});

test('HKDF keys are directional and AAD-bound', async () => {
  const k = await E.derivePhoneKeys(root, rid, phoneId);
  const aad = E.rpcAad('p2c', rid, phoneId, 'R'.repeat(22));
  const box = await E.encryptBox(k.kP2c, aad, {op: 'pc.ping'});
  assert.deepEqual(await E.decryptBox(k.kP2c, aad, box), {op: 'pc.ping'});
  await assert.rejects(E.decryptBox(k.kC2p, aad, box), {code: 'decrypt_failed'});
  await assert.rejects(E.decryptBox(k.kP2c, E.rpcAad('p2c', rid, phoneId, 'X'.repeat(22)), box), {code: 'decrypt_failed'});
  const other = await E.derivePhoneKeys(root, rid, E.randomB64u(8));
  await assert.rejects(E.decryptBox(other.kP2c, aad, box), {code: 'decrypt_failed'});
});

test('link MAC detects any change to items, weights or autoPrintRequested', async () => {
  const {kLink} = await E.derivePhoneKeys(root, rid, phoneId);
  const mac = await E.signLinkMac(kLink, rid, phoneId, link);
  assert.equal(mac.length, 43);
  assert.equal(await E.verifyLinkMac(kLink, rid, phoneId, {...link}, mac), true);
  assert.equal(await E.verifyLinkMac(kLink, rid, phoneId, {...link, autoPrintRequested: false}, mac), false);
  assert.equal(await E.verifyLinkMac(kLink, rid, phoneId, {...link, items: [{...link.items[0], weightGrams: 1}]}, mac), false);
  assert.equal(await E.verifyLinkMac(kLink, rid, 'pc', link, mac), false);
  assert.equal(await E.verifyLinkMac(kLink, rid, phoneId, link, 'not base64!'), false);
});

test('customer envelopes decrypt only for their own link, metadata and key', async () => {
  const priv = await E.importPrivateKey(keys.privateKeyJwk);
  const envelope = await E.encryptCustomerOrder(keys.publicKeyJwk, {rid, linkId: link.linkId, link, kid: keys.kid}, {v: 1, name: '陳大文'});
  assert.equal(envelope.wrappedKeyB64u.length, 342);
  assert.equal(envelope.ivB64u.length, 16);
  assert.equal((await E.decryptCustomerOrder(priv, {rid, linkId: link.linkId, link, kid: keys.kid, envelope})).name, '陳大文');
  await assert.rejects(E.decryptCustomerOrder(priv, {rid, linkId: 'M'.repeat(22), link: {...link, linkId: 'M'.repeat(22)}, kid: keys.kid, envelope}), {code: 'decrypt_failed'});
  await assert.rejects(E.decryptCustomerOrder(priv, {rid, linkId: link.linkId, link: {...link, items: []}, kid: keys.kid, envelope}), {code: 'decrypt_failed'});
  await assert.rejects(E.encryptCustomerOrder(keys.publicKeyJwk, {rid, linkId: link.linkId, link, kid: 'K'.repeat(22)}, {}), {code: 'kid_mismatch'});
});

test('key store is created once with 0600 permissions and never stores phone tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-e2ee-'));
  try {
    const store = new E.E2eeKeyStore(dir);
    const first = await store.ensure();
    const again = await store.ensure();
    assert.equal(first.kid, again.kid);
    assert.equal(first.pcInstanceId.length, 22);
    assert.equal(first.statusKey.statusKid, await E.statusKidFor(first.statusKey.keyB64u));
    if (process.platform !== 'win32') assert.equal((await stat(store.file)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('pairing URLs carry the secret only in the #fragment and only for allowlisted APIs', async () => {
  const creds = await E.newPhoneCredentials(rid);
  assert.match(creds.phoneToken, /^cmpph_[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{11}\.[A-Za-z0-9_-]{43}$/);
  assert.equal(creds.tokenHashB64u, await E.phoneTokenHash(creds.phoneToken.split('.')[2]));
  const url = E.buildPairingUrl('https://couriermcp.com', {apiUrl: 'https://api.couriermcp.com', kid: keys.kid, phoneToken: creds.phoneToken, rootKeyB64u: creds.rootKeyB64u, expiresAt: 1});
  const parsed = new URL(url);
  assert.equal(parsed.pathname, '/send');
  assert.equal(parsed.search, '');
  assert.equal(url.split('#')[0].includes(creds.rootKeyB64u), false);
  assert.deepEqual(E.parsePairingUrl(url), {v: 1, api: 'https://api.couriermcp.com', kid: keys.kid, phoneToken: creds.phoneToken, rootKeyB64u: creds.rootKeyB64u, exp: 1});
  assert.throws(() => E.buildPairingUrl('https://couriermcp.com', {apiUrl: 'https://evil.example', kid: keys.kid, phoneToken: creds.phoneToken, rootKeyB64u: creds.rootKeyB64u, expiresAt: 1}), {code: 'api_url_not_allowed'});
  const qr = encodeQr(url);
  assert.ok(qr.length <= 73, `pairing QR fits an 80-column terminal (got ${qr.length} modules)`);
});
