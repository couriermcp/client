/**
 * Strict Client Egress Credential Firewall.
 * Runs before EVERY outbound request to the CourierMCP stateless Worker.
 * Guarantees Tier-1 credentials NEVER leave the local machine.
 *
 * Key normalization and the banned list match the Worker's ingress guard
 * exactly (tests/fixtures/credential-parity.json), so anything the Worker
 * would refuse is stopped here first. The client additionally bans a few
 * local-only names and the live session canaries.
 */

export const FORBIDDEN_CREDENTIAL_KEYS = Object.freeze([
  'password', 'passwd', 'pwd', 'passcode', 'smsCode', 'otp', 'verifyToken', 'vt',
  'loginUser', 'remember-me', 'HTMSESSION', 'JSESSIONID',
  'ws_key', 'a2', 'pt_key', 'pt_pin', 'pt_token', 'pwdt_id', 'wq_skey', 'wjmpkey', 'thor', 'flash', 'pin',
  'cookie', 'cookies', 'set-cookie', 'authorization', 'proxy-authorization',
]);

// Stricter than the Worker: never useful outside this machine.
export const CLIENT_ONLY_FORBIDDEN_KEYS = Object.freeze(['mticket']);

export const FORBIDDEN_HEADERS = Object.freeze(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);

const COOKIE_NAMES = ['loginUser', 'remember-me', 'HTMSESSION', 'JSESSIONID', 'ws_key', 'pt_key', 'pt_pin', 'pt_token', 'pwdt_id', 'wq_skey', 'wjmpkey', 'thor', 'flash'];
const COOKIE_ASSIGNMENT = new RegExp(`(?:^|[\\s;&?,"'])(?:${COOKIE_NAMES.map(name => name.replace(/[-]/g, '\\-')).join('|')})=[^\\s;&,"']{6,}`, 'i');
const HEADER_LINE = /(?:^|[\r\n])\s*(?:set-)?cookie\s*:/i;

const MAX_DEPTH = 48;
const MAX_NODES = 20000;

export const normalizeKey = key => String(key).toLowerCase().replace(/[\s._-]+/g, '');

const BANNED = new Set([...FORBIDDEN_CREDENTIAL_KEYS, ...CLIENT_ONLY_FORBIDDEN_KEYS].map(normalizeKey));
const BANNED_HEADERS = new Set(FORBIDDEN_HEADERS);

export function isForbiddenKey(key) {
  const normalized = normalizeKey(key);
  if (BANNED.has(normalized)) return true;
  // x-ws-key, x-pt-pin, X-Cookie and the like.
  return normalized.startsWith('x') && BANNED.has(normalized.slice(1));
}

export function valueLooksLikeCredential(value) {
  if (typeof value !== 'string' || value.length < 8) return false;
  return COOKIE_ASSIGNMENT.test(value) || HEADER_LINE.test(value);
}

function blocked(message, field) {
  const err = new Error(`credential_egress_blocked: ${message}`);
  err.code = 'credential_egress_blocked';
  err.field = field;
  return err;
}

const pathOf = (parent, key) => typeof key === 'number' ? `${parent}[${key}]` : /^[A-Za-z_$][\w$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;

/** Returns the first credential finding in a JSON-like value, or null. */
export function inspectValue(root, {canaries = []} = {}) {
  const stack = [{value: root, path: '$', depth: 0}];
  let nodes = 0;
  while (stack.length) {
    const {value, path, depth} = stack.pop();
    if (++nodes > MAX_NODES) return {location: '$', reason: 'too_complex'};
    if (typeof value === 'string') {
      if (valueLooksLikeCredential(value)) return {location: path, reason: 'cookie_value'};
      if (canaries.some(canary => value.includes(canary))) return {location: path, reason: 'session_canary'};
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    if (depth >= MAX_DEPTH) return {location: path, reason: 'too_deep'};
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index--) stack.push({value: value[index], path: pathOf(path, index), depth: depth + 1});
      continue;
    }
    for (const key of Object.keys(value)) {
      const childPath = pathOf(path, key);
      if (isForbiddenKey(key)) return {location: childPath, reason: 'forbidden_key'};
      stack.push({value: value[key], path: childPath, depth: depth + 1});
    }
  }
  return null;
}

export function inspectHeaders(headers = {}) {
  const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries(headers || {});
  for (const [rawName, value] of entries) {
    const name = String(rawName).toLowerCase();
    if (BANNED_HEADERS.has(name) || isForbiddenKey(name)) return {location: `header:${rawName}`, reason: 'forbidden_header'};
    if (typeof value === 'string' && valueLooksLikeCredential(value)) return {location: `header:${rawName}`, reason: 'cookie_value'};
  }
  return null;
}

function canaryVariants(sessionCanaries) {
  return (sessionCanaries || [])
    .filter(s => typeof s === 'string' && s.length >= 8)
    .flatMap(s => [s, Buffer.from(s, 'utf8').toString('base64')]);
}

/**
 * Inspects headers and JSON body before sending to the Worker.
 * Throws `credential_egress_blocked` (with `field`) if any forbidden key,
 * cookie pattern, or active local session canary secret is detected.
 */
export function assertCleanWorkerEgress({headers = {}, body = null, sessionCanaries = []} = {}) {
  const header = inspectHeaders(headers);
  if (header) throw blocked(`forbidden header "${header.location.slice('header:'.length)}"`, header.location);
  const finding = inspectValue(body, {canaries: canaryVariants(sessionCanaries)});
  if (finding) {
    const why = finding.reason === 'session_canary' ? 'active local session secret detected'
      : finding.reason === 'forbidden_key' ? 'forbidden key'
        : finding.reason === 'cookie_value' ? 'forbidden cookie value' : 'body too complex to inspect';
    throw blocked(`${why} at ${finding.location}`, finding.location);
  }
  return true;
}

// Carrier-echoed member/PIN identifiers stripped before forwarding responses to the Worker
// so live carrier payloads never trip the egress canary firewall.
const CARRIER_RESPONSE_STRIP_KEYS = new Set(
  ['userPin', 'createPin', 'operatorPin', 'memberId', 'memNo'].map(normalizeKey),
);

/**
 * Strips any forbidden Tier-1 credential keys (and carrier-echoed PIN/member fields)
 * from a carrier response object before forwarding non-secret business fields to the Worker.
 */
export function stripForbiddenKeys(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripForbiddenKeys);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isForbiddenKey(k) || CARRIER_RESPONSE_STRIP_KEYS.has(normalizeKey(k))) continue;
    out[k] = stripForbiddenKeys(v);
  }
  return out;
}

/**
 * MCP/RPC replies must never throw on an egress hit (the caller would hang
 * until its deadline). This returns a sanitized error result naming only the
 * offending field path.
 */
export function egressBlockedResult(field) {
  const structuredContent = {code: 'egress_blocked', message: 'The reply was withheld on the shop computer because it looked like it contained a credential.', field: String(field || '$').slice(0, 200)};
  return {isError: true, content: [{type: 'text', text: JSON.stringify(structuredContent)}], structuredContent};
}
