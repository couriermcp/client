import {webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {atomicWriteJson} from './config-store.mjs';
import {runtimePaths} from './paths.mjs';

/**
 * Phone <-> PC and customer -> PC end-to-end encryption for the order-link relay.
 * Pure Node 22 Web Crypto (webcrypto.subtle); every string, key derivation and
 * AAD layout matches the browser implementation byte-for-byte.
 */

const subtle = webcrypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const PHONE_TOKEN_PREFIX = 'cmpph_';
export const ORDER_ALG = 'RSA-OAEP-256+A256GCM';

export const b64u = bytes => Buffer.from(bytes).toString('base64url');
export function fromB64u(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw codeError('invalid_base64url', 'Invalid base64url string.');
  return new Uint8Array(Buffer.from(text, 'base64url'));
}
export const randomBytes = n => webcrypto.getRandomValues(new Uint8Array(n));
export const randomB64u = n => b64u(randomBytes(n));
export const randomId22 = () => randomB64u(16).slice(0, 22);

function codeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function canonicalize(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.normalize('NFC');
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw codeError('canonical_json', 'Non-finite number in canonical JSON.');
    return value;
  }
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key.normalize('NFC')] = canonicalize(value[key]);
    }
    return out;
  }
  throw codeError('canonical_json', 'Unsupported type in canonical JSON.');
}

export const canonicalJson = value => JSON.stringify(canonicalize(value));

export async function sha256B64u(input) {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  return b64u(new Uint8Array(await subtle.digest('SHA-256', bytes)));
}

export const computeLinkId = async secret22 => (await sha256B64u(`cmp/link-id/v1|${secret22}`)).slice(0, 22);
export const computeKid = async jwk => (await sha256B64u(canonicalJson({e: jwk.e, kty: jwk.kty, n: jwk.n}))).slice(0, 22);
export const phoneTokenHash = secret43 => sha256B64u(secret43);
export const statusKidFor = async keyB64u => (await sha256B64u(`cmp/status-kid/v1|${keyB64u}`)).slice(0, 22);

export const rpcAad = (direction, rid, phoneId, rpcId) => `cmp/rpc/v1|${direction}|${rid}|${phoneId}|${rpcId}`;
export const statusAad = (rid, linkId, statusKid, seq) => `cmp/status/v1|${rid}|${linkId}|${statusKid}|${String(seq)}`;
export async function orderAad(rid, linkId, link, kid) {
  return `cmp/order/v1|${rid}|${linkId}|${await sha256B64u(canonicalJson(link))}|${kid}`;
}
export const linkMacMessage = (rid, createdBy, link) => `cmp/link-mac/v1|${rid}|${createdBy}|${canonicalJson(link)}`;

// --- keys ---

export async function generateShopKeyPair() {
  const pair = await subtle.generateKey(
    {name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'},
    true,
    ['encrypt', 'decrypt'],
  );
  const pub = await subtle.exportKey('jwk', pair.publicKey);
  const privateKeyJwk = await subtle.exportKey('jwk', pair.privateKey);
  const publicKeyJwk = {kty: 'RSA', n: pub.n, e: pub.e};
  return {publicKeyJwk, privateKeyJwk, kid: await computeKid(publicKeyJwk)};
}

export const importPrivateKey = jwk => subtle.importKey('jwk', {...jwk, alg: 'RSA-OAEP-256', key_ops: ['decrypt']}, {name: 'RSA-OAEP', hash: 'SHA-256'}, false, ['decrypt']);
export const importPublicKey = jwk => subtle.importKey('jwk', {kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RSA-OAEP-256', ext: true, key_ops: ['encrypt']}, {name: 'RSA-OAEP', hash: 'SHA-256'}, false, ['encrypt']);
export const importAesKey = raw => subtle.importKey('raw', raw, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
export const importHmacKey = raw => subtle.importKey('raw', raw, {name: 'HMAC', hash: 'SHA-256', length: 256}, false, ['sign', 'verify']);

/**
 * HKDF-SHA256 directional keys from one 32-byte per-phone root key:
 * k_p2c (phone -> PC), k_c2p (PC -> phone), k_link (link-metadata HMAC).
 */
export async function derivePhoneKeys(rootBytes, rid, phoneId) {
  const base = await subtle.importKey('raw', rootBytes, {name: 'HKDF'}, false, ['deriveKey']);
  const salt = encoder.encode(rid);
  const derive = (label, algorithm, usages) => subtle.deriveKey(
    {name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(`cmp/k/${label}/v1|${phoneId}`)},
    base, algorithm, false, usages,
  );
  return {
    kP2c: await derive('p2c', {name: 'AES-GCM', length: 256}, ['encrypt', 'decrypt']),
    kC2p: await derive('c2p', {name: 'AES-GCM', length: 256}, ['encrypt', 'decrypt']),
    kLink: await derive('link', {name: 'HMAC', hash: 'SHA-256', length: 256}, ['sign', 'verify']),
  };
}

export async function signLinkMac(hmacKey, rid, createdBy, link) {
  return b64u(new Uint8Array(await subtle.sign('HMAC', hmacKey, encoder.encode(linkMacMessage(rid, createdBy, link)))));
}

export async function verifyLinkMac(hmacKey, rid, createdBy, link, macB64u) {
  try {
    return await subtle.verify('HMAC', hmacKey, fromB64u(macB64u), encoder.encode(linkMacMessage(rid, createdBy, link)));
  } catch {
    return false;
  }
}

// --- boxes ---

export async function encryptBox(aesKey, aad, payload) {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({name: 'AES-GCM', iv, additionalData: encoder.encode(aad)}, aesKey, encoder.encode(JSON.stringify(payload)));
  return {ivB64u: b64u(iv), ctB64u: b64u(new Uint8Array(ct))};
}

export async function decryptBox(aesKey, aad, box) {
  try {
    const pt = await subtle.decrypt({name: 'AES-GCM', iv: fromB64u(box?.ivB64u), additionalData: encoder.encode(aad)}, aesKey, fromB64u(box?.ctB64u));
    return JSON.parse(decoder.decode(pt));
  } catch {
    throw codeError('decrypt_failed', 'Ciphertext failed authentication.');
  }
}

/** Browser-equivalent customer envelope (used by tests and local tooling). */
export async function encryptCustomerOrder(publicKeyJwk, {rid, linkId, link, kid}, payload) {
  if ((await computeKid(publicKeyJwk)) !== kid) throw codeError('kid_mismatch', 'Public key fingerprint mismatch (kid).');
  const rsa = await importPublicKey(publicKeyJwk);
  const raw = randomBytes(32);
  const aes = await subtle.importKey('raw', raw, {name: 'AES-GCM'}, false, ['encrypt']);
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({name: 'AES-GCM', iv, additionalData: encoder.encode(await orderAad(rid, linkId, link, kid))}, aes, encoder.encode(JSON.stringify(payload)));
  const wrapped = await subtle.encrypt({name: 'RSA-OAEP'}, rsa, raw);
  return {v: 1, alg: ORDER_ALG, kid, wrappedKeyB64u: b64u(new Uint8Array(wrapped)), ivB64u: b64u(iv), ctB64u: b64u(new Uint8Array(ct))};
}

export async function decryptCustomerOrder(privateKey, {rid, linkId, link, kid, envelope}) {
  if (envelope?.v !== 1 || envelope.alg !== ORDER_ALG || envelope.kid !== kid || link?.kid !== kid) {
    throw codeError('decrypt_failed', 'Envelope does not match this shop key.');
  }
  try {
    const raw = await subtle.decrypt({name: 'RSA-OAEP'}, privateKey, fromB64u(envelope.wrappedKeyB64u));
    const aes = await subtle.importKey('raw', raw, {name: 'AES-GCM'}, false, ['decrypt']);
    const pt = await subtle.decrypt(
      {name: 'AES-GCM', iv: fromB64u(envelope.ivB64u), additionalData: encoder.encode(await orderAad(rid, linkId, link, kid))},
      aes, fromB64u(envelope.ctB64u),
    );
    return JSON.parse(decoder.decode(pt));
  } catch {
    throw codeError('decrypt_failed', 'Customer envelope failed to decrypt.');
  }
}

// --- local key store (~/.couriermcp/e2ee-key.json, 0600) ---

export class E2eeKeyStore {
  constructor(dataDir) {
    this.file = runtimePaths(dataDir).e2eeKeyFile;
  }

  async load() {
    try {
      return JSON.parse(await readFile(this.file, 'utf8'));
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async save(state) {
    await atomicWriteJson(this.file, state, 0o600);
    return state;
  }

  async ensure() {
    const existing = await this.load();
    if (existing) return existing;
    const keys = await generateShopKeyPair();
    const statusKeyB64u = randomB64u(32);
    return this.save({
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      pcInstanceId: randomId22(),
      rid: null,
      kid: keys.kid,
      publicKeyJwk: keys.publicKeyJwk,
      privateKeyJwk: keys.privateKeyJwk,
      pcLinkKeyB64u: randomB64u(32),
      statusKey: {statusKid: await statusKidFor(statusKeyB64u), keyB64u: statusKeyB64u},
      phones: {},
    });
  }
}

export async function rotateStatusKey(state) {
  const keyB64u = randomB64u(32);
  state.statusKey = {statusKid: await statusKidFor(keyB64u), keyB64u};
  return state.statusKey;
}

/** Fresh per-phone credentials: the DO only ever sees `tokenHashB64u`. */
export async function newPhoneCredentials(rid, phoneId = randomB64u(8)) {
  const secret = randomB64u(32);
  return {
    phoneId,
    phoneToken: `${PHONE_TOKEN_PREFIX}${rid}.${phoneId}.${secret}`,
    tokenHashB64u: await phoneTokenHash(secret),
    rootKeyB64u: randomB64u(32),
  };
}

export function isAllowedApiUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.hostname === 'api.couriermcp.com') return true;
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  } catch {
    return false;
  }
}

/**
 * `#pair=` fragment for one phone. Fragments are never sent in HTTP requests;
 * the QR is single-use and dies after PAIRING_TTL_MS or the first `pair.claim`.
 * rid and phoneId are carried inside phoneToken (cmpph_<rid>.<phoneId>.<secret>);
 * shopName and the status key arrive in the encrypted pair.claim reply.
 */
export function buildPairingUrl(webUrl, {apiUrl, kid, phoneToken, rootKeyB64u, expiresAt}) {
  if (!isAllowedApiUrl(apiUrl)) throw codeError('api_url_not_allowed', `Pairing only supports the official API or a loopback dev Worker, not ${apiUrl}.`);
  const payload = {v: 1, api: apiUrl.replace(/\/+$/, ''), kid, phoneToken, rootKeyB64u, exp: expiresAt};
  return `${String(webUrl || 'https://couriermcp.com').replace(/\/+$/, '')}/send#pair=${b64u(encoder.encode(JSON.stringify(payload)))}`;
}

export function parsePairingUrl(url) {
  const hash = new URL(url).hash;
  const match = /^#pair=([A-Za-z0-9_-]+)$/.exec(hash);
  if (!match) throw codeError('invalid_pairing_url', 'Not a CourierMCP pairing link.');
  return JSON.parse(decoder.decode(fromB64u(match[1])));
}
