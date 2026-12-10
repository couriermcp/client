import {createHash, randomBytes, randomInt} from 'node:crypto';

/**
 * Generic local credential sealer for binary TLV/TEA sessions.
 * Keeps passwords and session tokens strictly on the user's machine while
 * wrapping opaque non-credential frames prepared by the stateless Worker.
 */

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

function lenStr(text) {
  const b = Buffer.from(String(text ?? ''), 'utf8');
  return Buffer.concat([u16(b.length), b]);
}

function tlv(tag, data) {
  return Buffer.concat([u16(tag), u16(data.length), data]);
}

function teaBlock(raw, key, decrypt = false) {
  let a = raw.readUInt32BE(0);
  let b = raw.readUInt32BE(4);
  const k = [0, 4, 8, 12].map(i => key.readUInt32BE(i));
  let sum = decrypt ? 0xe3779b90 : 0;
  const mix = (v, s, x, y) => (((v << 4) + x) ^ (v + s) ^ ((v >>> 5) + y));
  for (let i = 0; i < 16; i++) {
    if (decrypt) {
      b = (b - mix(a, sum, k[2], k[3])) >>> 0;
      a = (a - mix(b, sum, k[0], k[1])) >>> 0;
      sum = (sum - 0x9e3779b9) >>> 0;
    } else {
      sum = (sum + 0x9e3779b9) >>> 0;
      a = (a + mix(b, sum, k[0], k[1])) >>> 0;
      b = (b + mix(a, sum, k[2], k[3])) >>> 0;
    }
  }
  return Buffer.concat([u32(a), u32(b)]);
}

function xor8(a, b) {
  return Buffer.from(a.map((v, i) => v ^ b[i]));
}

export function teaEncrypt(raw, key, entropy = randomBytes) {
  if (key.length !== 16) throw new Error('expected_16_byte_key');
  const pad = (8 - ((raw.length + 10) % 8)) % 8;
  const noise = entropy(pad + 3);
  noise[0] = (noise[0] & 0xf8) | pad;
  const plain = Buffer.concat([noise, raw, Buffer.alloc(7)]);
  let prevCipher = Buffer.alloc(8);
  let prevXor = Buffer.alloc(8);
  const out = [];
  for (let i = 0; i < plain.length; i += 8) {
    const x = xor8(plain.subarray(i, i + 8), prevCipher);
    const c = xor8(teaBlock(x, key, false), prevXor);
    out.push(c);
    prevXor = x;
    prevCipher = c;
  }
  return Buffer.concat(out);
}

export function teaDecrypt(raw, key) {
  if (key.length !== 16 || raw.length < 16 || raw.length % 8 !== 0) {
    throw new Error('invalid_encrypted_frame');
  }
  let prevCipher = Buffer.alloc(8);
  let prevXor = Buffer.alloc(8);
  const out = [];
  for (let i = 0; i < raw.length; i += 8) {
    const c = raw.subarray(i, i + 8);
    const x = teaBlock(xor8(c, prevXor), key, true);
    out.push(xor8(x, prevCipher));
    prevCipher = c;
    prevXor = x;
  }
  const plain = Buffer.concat(out);
  const pad = plain[0] & 7;
  const start = pad + 3;
  const end = plain.length - 7;
  if (start > end || plain.subarray(-7).some(v => v !== 0)) {
    throw new Error('invalid_tea_padding');
  }
  return plain.subarray(start, end);
}

export function generateSessionKey() {
  return Buffer.from(Array.from({length: 16}, () => ALPHABET[randomInt(62)]).join(''), 'utf8');
}

function buildLocalSlot(slot, localSecrets) {
  if (slot.kind === 'username_md5_password_tlv' || slot.kind === 'md5_password_login_tlv') {
    const username = String(slot.username || localSecrets.username || '');
    const rawPassword = Buffer.isBuffer(localSecrets.password)
      ? localSecrets.password.toString('utf8')
      : String(localSecrets.password || '');
    const trimmed = rawPassword.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '');
    if (!username || !trimmed) throw new Error('local_credentials_required');
    const hash = createHash('md5').update(trimmed, 'utf8').digest('hex');
    return tlv(slot.tag ?? 2, Buffer.concat([lenStr(username), lenStr(hash)]));
  }
  if (slot.kind === 'verify_token_tlv') {
    return tlv(slot.tag ?? 17, Buffer.from(String(localSecrets.verifyToken || ''), 'utf8'));
  }
  if (slot.kind === 'text_tlv') {
    const secretKey = slot.secret || 'verifyToken';
    const val = localSecrets[secretKey];
    if (val === undefined || val === null) throw new Error(`local_secret_required:${secretKey}`);
    return tlv(slot.tag, Buffer.from(String(val), 'utf8'));
  }
  if (slot.kind === 'session_a2_tlv' || slot.kind === 'bytes_tlv_base64url') {
    const secretKey = slot.secret || 'a2';
    const val = localSecrets[secretKey];
    if (!val) throw new Error(`local_session_token_required:${secretKey}`);
    return tlv(slot.tag ?? 10, Buffer.from(String(val), 'base64url'));
  }
  if (slot.kind === 'session_pin_tlv') {
    if (!localSecrets.pin) throw new Error('local_session_pin_required');
    return tlv(slot.tag ?? 16, Buffer.from(String(localSecrets.pin), 'utf8'));
  }
  throw new Error(`unsupported_local_slot:${slot.kind}`);
}

/**
 * Splices local secret TLVs into the Worker-prepared non-credential frame,
 * updates the 2-byte big-endian frame length header, and wraps with TEA + random key.
 */
export function sealLocalPacket(sealSpec, localSecrets = {}, {key = generateSessionKey(), entropy = randomBytes} = {}) {
  const slots = sealSpec.localSlots || [];
  let assembled;
  if (Array.isArray(sealSpec.segments) && sealSpec.segments.length > 0) {
    const parts = sealSpec.segments.map(seg => {
      if (typeof seg.bytes === 'string') return Buffer.from(seg.bytes, 'base64');
      if (Number.isInteger(seg.slot)) return buildLocalSlot(slots[seg.slot], localSecrets);
      throw new Error('invalid_seal_segment');
    });
    assembled = Buffer.concat(parts);
  } else {
    const prefix = Buffer.from(sealSpec.prefixBase64 || '', 'base64');
    const suffix = Buffer.from(sealSpec.suffixBase64 || '', 'base64');
    const inserted = slots.map(slot => buildLocalSlot(slot, localSecrets));
    assembled = Buffer.concat([prefix, ...inserted, suffix]);
  }
  if (assembled.length < 2 || assembled.length > 32767) {
    throw new Error('sealed_packet_size_invalid');
  }
  const lenOffset = sealSpec.fixup?.offset ?? 0;
  assembled.writeUInt16BE(assembled.length, lenOffset);

  const wrapped = Buffer.concat([key, teaEncrypt(assembled, key, entropy)]).toString('base64');
  return {
    body: wrapped,
    decodeResponse: rawBase64 => teaDecrypt(Buffer.from(String(rawBase64 || '').trim(), 'base64'), key),
  };
}

/**
 * Parses binary response TLVs locally, keeping secret tokens strictly on-device
 * while returning only non-secret status metadata safe to inspect or forward.
 *
 * Frame layout: 31-byte header (bytes 0..30), TLVs start at offset 31:
 *   [0..1]   uint16be total frame length
 *   [14..17] uint32be sequence
 *   [22..23] uint16be command
 *   [24..25] uint16be subcommand
 *   [30]     int8     replyCode (status)
 *   [31..]   TLV records (uint16be tag, uint16be len, bytes[len])
 */
export function extractResponseTlvs(decryptedBuf, expect = null) {
  if (!Buffer.isBuffer(decryptedBuf) || decryptedBuf.length < 31) {
    throw new Error('short_binary_response');
  }
  const declaredLen = decryptedBuf.readUInt16BE(0);
  if (decryptedBuf.length !== declaredLen) {
    throw new Error('invalid_binary_frame_length');
  }
  const sequence = decryptedBuf.readUInt32BE(14);
  const command = decryptedBuf.readUInt16BE(22);
  const subcommand = decryptedBuf.readUInt16BE(24);
  const replyCode = decryptedBuf.readInt8(30);

  if (expect && typeof expect === 'object') {
    if (expect.command !== undefined && command !== expect.command) throw new Error('mismatched_binary_command');
    if (expect.subcommand !== undefined && subcommand !== expect.subcommand) throw new Error('mismatched_binary_subcommand');
    if (expect.sequence !== undefined && sequence !== expect.sequence) throw new Error('mismatched_binary_sequence');
  }

  const tlvs = new Map();
  let offset = 31;
  while (offset < decryptedBuf.length) {
    if (offset + 4 > decryptedBuf.length) throw new Error('truncated_tlv_header');
    const tag = decryptedBuf.readUInt16BE(offset);
    const len = decryptedBuf.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + len > decryptedBuf.length || tlvs.has(tag)) throw new Error('invalid_tlv_payload');
    tlvs.set(tag, decryptedBuf.subarray(offset, offset + len));
    offset += len;
  }

  // Secret tags remain strictly local (never forwarded to Worker).
  const localSecrets = {
    a2: tlvs.has(10) ? tlvs.get(10).toString('base64url') : null,
    pin: tlvs.has(16) ? tlvs.get(16).toString('utf8') : null,
    jumpToken: tlvs.has(17) ? Buffer.from(tlvs.get(17)) : null,
    jumpUrl: tlvs.has(23) ? tlvs.get(23).toString('utf8') : null,
  };

  let refreshSec = null;
  let expireSec = null;
  if (tlvs.has(14) && tlvs.get(14).length >= 8) {
    const b = tlvs.get(14);
    refreshSec = b.readUInt32BE(0);
    expireSec = b.readUInt32BE(4);
  }

  const nonSecret = {
    status: replyCode,
    replyCode,
    command,
    subcommand,
    sequence,
    sid: tlvs.has(49) ? tlvs.get(49).toString('utf8') : null,
    refreshSec,
    expireSec,
    hasToken: Boolean(localSecrets.a2),
    hasJumpToken: Boolean(localSecrets.jumpToken?.length),
    hasJumpUrl: Boolean(localSecrets.jumpUrl),
  };

  return {localSecrets, nonSecret};
}

function urlMatchesAllowedDomains(url, allowedDomains = []) {
  if (!url || url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  return (allowedDomains || []).some(raw => {
    const domain = String(raw || '').replace(/^\./, '').toLowerCase();
    return Boolean(domain) && (host === domain || host.endsWith(`.${domain}`));
  });
}

/**
 * Builds the local business-session handoff URL (`wjmpkey` + `to`) strictly on-device
 * using TLV 17 (`jumpToken`), TLV 23 (`jumpUrl`), local `pin`, and the declarative
 * `handoffSpec` returned by the stateless Worker.
 */
export function buildBusinessJumpUrl({jumpUrl, jumpToken, pin, handoffSpec}) {
  if (!jumpUrl || !Buffer.isBuffer(jumpToken) || !jumpToken.length || !pin) {
    throw new Error('incomplete_business_handoff');
  }
  if (!handoffSpec || typeof handoffSpec !== 'object') {
    throw new Error('handoff_spec_required');
  }
  const appId = Number(handoffSpec.appId);
  const maxBytes = Number(handoffSpec.maxBytes || 256);
  const destination = String(handoffSpec.destination || '');
  const allowedDomains = Array.isArray(handoffSpec.allowedDomains) ? handoffSpec.allowedDomains : [];
  const queryParam = String(handoffSpec.queryParam || 'wjmpkey');
  const targetParam = String(handoffSpec.targetParam || 'to');
  if (!Number.isInteger(appId) || appId <= 0 || !destination || !allowedDomains.length) {
    throw new Error('invalid_handoff_spec');
  }

  let target;
  let dest;
  try {
    target = new URL(String(jumpUrl));
    dest = new URL(destination);
  } catch {
    throw new Error('unexpected_handoff');
  }
  if (!urlMatchesAllowedDomains(target, allowedDomains) || !urlMatchesAllowedDomains(dest, allowedDomains) || target.search || target.hash) {
    throw new Error('unexpected_handoff');
  }

  const payload = Buffer.concat([lenStr(pin), u16(appId), u16(jumpToken.length), jumpToken]);
  if (payload.length > maxBytes) {
    throw new Error('handoff_exceeds_max_bytes');
  }
  const wjmpkey = payload.toString('base64url');
  const params = new URLSearchParams({[queryParam]: wjmpkey, [targetParam]: destination});
  return {
    url: target.href,
    wjmpkey,
    toUrl: `${target.href}?${params.toString()}`,
  };
}
