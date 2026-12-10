import {createDecipheriv} from 'node:crypto';
import {stripForbiddenKeys} from './egress-guard.mjs';

function parseUrlSafe(input) {
  if (input instanceof URL) return input;
  if (typeof input === 'string' && input) {
    try { return new URL(input); } catch { return null; }
  }
  return null;
}

function domainMatches(hostname, cookieDomain, hostOnly = false) {
  const host = String(hostname || '').toLowerCase();
  const dom = String(cookieDomain || '').replace(/^\./, '').toLowerCase();
  if (!dom) return true;
  if (host === dom) return true;
  return !hostOnly && host.endsWith(`.${dom}`);
}

function pathMatches(pathname, cookiePath = '/') {
  const path = String(cookiePath || '/');
  const target = String(pathname || '/');
  if (target === path) return true;
  return target.startsWith(path.endsWith('/') ? path : `${path}/`);
}

/**
 * RFC-style domain/path-scoped cookie jar helpers for strictly local carrier HTTP sessions.
 * Remains backwards-compatible with legacy jar arrays that omit domain/path/hostOnly.
 */
export function applySetCookies(jar = [], setCookies = [], url = '', {allowedDomains = null, now = Date.now()} = {}) {
  const parsedUrl = parseUrlSafe(url);
  const out = [];
  for (const item of jar || []) {
    if (item?.name) out.push({...item});
  }

  for (const raw of setCookies || []) {
    const parts = String(raw || '').split(';').map(s => s.trim()).filter(Boolean);
    if (!parts.length) continue;
    const eq = parts[0].indexOf('=');
    if (eq <= 0) continue;
    const name = parts[0].slice(0, eq).trim();
    const value = parts[0].slice(eq + 1).trim();
    const item = {
      name,
      value,
      domain: parsedUrl ? parsedUrl.hostname.toLowerCase() : '',
      hostOnly: true,
      path: '/',
      secure: false,
      expires: null,
      url: parsedUrl ? parsedUrl.href : String(url || ''),
    };
    let maxAge;
    for (const attr of parts.slice(1)) {
      const [ak, ...avParts] = attr.split('=');
      const akLow = ak.trim().toLowerCase();
      const av = avParts.join('=').trim();
      if (akLow === 'domain' && av) {
        item.domain = av.replace(/^\./, '').toLowerCase();
        item.hostOnly = false;
      } else if (akLow === 'path' && av) {
        item.path = av.startsWith('/') ? av : '/';
      } else if (akLow === 'secure') {
        item.secure = true;
      } else if (akLow === 'max-age' && /^-?\d+$/.test(av)) {
        maxAge = Number(av);
      } else if (akLow === 'expires') {
        const parsed = Date.parse(av);
        if (Number.isFinite(parsed)) item.expires = parsed;
      }
    }
    if (maxAge !== undefined) item.expires = now + maxAge * 1000;

    // Enforce RFC domain-scoping when a request URL is known.
    if (parsedUrl && item.domain) {
      const reqHost = parsedUrl.hostname.toLowerCase();
      if (!(reqHost === item.domain || reqHost.endsWith(`.${item.domain}`))) continue;
    }
    if (Array.isArray(allowedDomains) && allowedDomains.length && item.domain) {
      const allowed = allowedDomains.some(d => domainMatches(item.domain, d, false));
      if (!allowed) continue;
    }

    const idx = out.findIndex(existing => {
      if (existing.name !== item.name) return false;
      const existingDom = String(existing.domain || '').toLowerCase();
      const existingPath = existing.path || '/';
      if (!existingDom && !item.domain) return existingPath === item.path;
      if (!existingDom || !item.domain) return true;
      return existingDom === item.domain && existingPath === item.path;
    });
    if (idx >= 0) out.splice(idx, 1);

    if (value && (item.expires === null || item.expires > now)) {
      out.push(item);
    }
  }
  return out;
}

/**
 * Formats a Cookie header from the jar.
 * Accepts `(jar, now)` for backwards compatibility OR `(jar, url, now)` for
 * RFC-style domain/path/secure matching.
 */
export function formatCookieHeader(jar = [], urlOrNow = Date.now(), maybeNow = Date.now()) {
  let targetUrl = null;
  let now = Date.now();
  if (typeof urlOrNow === 'number') {
    now = urlOrNow;
  } else {
    targetUrl = parseUrlSafe(urlOrNow);
    now = Number.isFinite(maybeNow) ? maybeNow : Date.now();
  }

  const matched = (jar || []).filter(c => {
    if (!c?.name || !c?.value) return false;
    if (c.expires != null && c.expires <= now) return false;
    if (targetUrl) {
      if (c.domain && !domainMatches(targetUrl.hostname, c.domain, Boolean(c.hostOnly))) return false;
      if (c.path && !pathMatches(targetUrl.pathname, c.path)) return false;
      if (c.secure && targetUrl.protocol !== 'https:') return false;
    }
    return true;
  });

  // More specific paths first (RFC 6265 §5.4).
  matched.sort((a, b) => String(b.path || '/').length - String(a.path || '/').length);
  const seen = new Set();
  const pairs = [];
  for (const c of matched) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    pairs.push(`${c.name}=${c.value}`);
  }
  return pairs.join('; ');
}

function decodeBody(rawText, responseDecode) {
  if (!responseDecode || responseDecode.mode === 'text') {
    return {text: rawText, json: null};
  }
  if (responseDecode.mode === 'aes_cbc_base64') {
    try {
      const key = Buffer.from(responseDecode.keyBase64, 'base64');
      const iv = Buffer.from(responseDecode.ivBase64, 'base64');
      const decipher = createDecipheriv('aes-128-cbc', key, iv);
      const plain = Buffer.concat([
        decipher.update(Buffer.from(rawText.trim(), 'base64')),
        decipher.final(),
      ]).toString('utf8');
      let json = null;
      try { json = JSON.parse(plain); } catch { /* plain text */ }
      return {text: plain, json};
    } catch {
      // Carrier returned unencrypted JSON/text (e.g. error_response code 424 / HTTP 401).
      let json = null;
      try { json = JSON.parse(rawText); } catch { /* non-json */ }
      return {text: rawText, json};
    }
  }
  let json = null;
  try { json = JSON.parse(rawText); } catch { /* non-json */ }
  return {text: rawText, json};
}

const CARRIER_ECHO_ID_KEY_RE = /(?:^|[_-])?(?:expect)?memberid$|memno$|(?:user|create|operator|sender|receiver)pin$/i;

function scrubCarrierEchoes(value, canaries = []) {
  if (typeof value === 'string') {
    let out = value;
    for (const c of canaries) {
      if (c && c.length >= 8 && out.includes(c)) {
        out = out.split(c).join('[REDACTED_LOCAL]');
      }
    }
    return out;
  }
  if (Array.isArray(value)) return value.map(item => scrubCarrierEchoes(item, canaries));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (CARRIER_ECHO_ID_KEY_RE.test(k)) continue;
      out[k] = scrubCarrierEchoes(v, canaries);
    }
    return out;
  }
  return value;
}

function isEmptyCarrierResult(decoded) {
  const j = decoded?.json;
  if (!j || typeof j !== 'object') return false;
  if (j.success === false) return true;
  if ('obj' in j && (j.obj == null || (Array.isArray(j.obj) && j.obj.length === 0))) return true;
  return false;
}

/**
 * Executes a Worker-prepared `http_request` directly from the user's local machine/IP.
 * Injects local carrier credentials ONLY in memory, updates local cookie jars from Set-Cookie,
 * and strips all HTTP headers + forbidden credential keys before returning sanitized body data.
 */
export async function executeLocalHttpRequest(preparedReq, {sessionStore, fetchImpl = fetch} = {}) {
  const headers = {...(preparedReq.headers || {})};
  const channel = preparedReq.authChannel || 'public.als';

  // Inject local credentials strictly in memory based on authChannel.
  if (channel === 'sf.website') {
    const sfJar = await sessionStore.getCookieJar('sf.website');
    const cookie = formatCookieHeader(sfJar, preparedReq.url);
    if (!cookie) {
      const err = new Error('sf_login_required');
      err.code = 'sf_login_required';
      throw err;
    }
    headers.Cookie = cookie;
  } else if (channel === 'sf.qr_poll' || (Array.isArray(preparedReq.localCookies) && preparedReq.localCookies.includes('HTMSESSION'))) {
    const htmSession = sessionStore.getEphemeral('sf.htmsession');
    if (htmSession) headers.Cookie = `HTMSESSION=${htmSession}`;
  } else if (channel === 'jd.gateway') {
    const jdApp = await sessionStore.getSession('jd.app');
    if (!jdApp?.a2) {
      const err = new Error('jd_app_login_required');
      err.code = 'jd_app_login_required';
      throw err;
    }
    headers.Cookie = `ws_key=${jdApp.a2}`;
  } else if (channel === 'jd.business') {
    const jdBizJar = await sessionStore.getCookieJar('jd.business');
    const cookie = formatCookieHeader(jdBizJar, preparedReq.url);
    if (!cookie) {
      const err = new Error('jd_business_session_required');
      err.code = 'jd_business_session_required';
      throw err;
    }
    headers.Cookie = cookie;
  }

  const urls = [preparedReq.url, ...(Array.isArray(preparedReq.fallbackUrls) ? preparedReq.fallbackUrls.filter(u => typeof u === 'string' && /^https?:\/\//.test(u)) : [])];
  const timeoutMs = Number.isFinite(preparedReq.timeoutMs) && preparedReq.timeoutMs > 0 ? preparedReq.timeoutMs : 20000;
  const decodeSpec = preparedReq.responseDecode || {mode: 'json'};
  const retryOnEmpty = Boolean(preparedReq.retryOnEmptyObj || (preparedReq.localOnly && urls.length > 1));

  let response = null;
  let activeUrl = urls[0];
  let decoded = null;
  let bodyBase64 = null;

  for (let i = 0; i < urls.length; i++) {
    const last = i === urls.length - 1;
    activeUrl = urls[i];
    const reqHeaders = {...headers};
    if (i > 0 && channel === 'sf.website') {
      const sfJar = await sessionStore.getCookieJar('sf.website');
      const cookie = formatCookieHeader(sfJar, activeUrl);
      if (cookie) reqHeaders.Cookie = cookie;
    } else if (i > 0 && channel === 'jd.business') {
      const jdBizJar = await sessionStore.getCookieJar('jd.business');
      const cookie = formatCookieHeader(jdBizJar, activeUrl);
      if (cookie) reqHeaders.Cookie = cookie;
    }
    try {
      response = await fetchImpl(activeUrl, {
        method: preparedReq.method || 'GET',
        headers: reqHeaders,
        body: preparedReq.body ?? undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (last) throw err;
      continue;
    }
    if (response.status >= 500 && !last) {
      await response.body?.cancel?.().catch?.(() => {});
      continue;
    }
    if (decodeSpec.mode === 'binary_base64') {
      const buf = Buffer.from(await response.arrayBuffer());
      bodyBase64 = buf.toString('base64');
      decoded = {text: null, json: null};
      break;
    }
    const rawText = await response.text();
    decoded = decodeBody(rawText, decodeSpec);
    if (retryOnEmpty && response.status >= 200 && response.status < 300 && isEmptyCarrierResult(decoded) && !last) {
      continue;
    }
    break;
  }

  const setCookies = typeof response.headers?.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];

  if (setCookies.length > 0 && sessionStore) {
    if (channel === 'sf.website' || channel === 'sf.qr_poll' || channel === 'sf.none') {
      // Keep HTMSESSION strictly ephemeral so getqrcode during re-renew never pollutes sf.website jar.
      const htm = setCookies.find(c => c.toLowerCase().startsWith('htmsession='));
      if (htm) {
        sessionStore.setEphemeral('sf.htmsession', htm.split(';')[0].slice('HTMSESSION='.length));
      }
      const persistCookies = (channel === 'sf.none' || channel === 'sf.qr_poll')
        ? setCookies.filter(c => !c.toLowerCase().startsWith('htmsession='))
        : setCookies;
      if (persistCookies.length > 0) {
        const nextJar = applySetCookies(await sessionStore.getCookieJar('sf.website'), persistCookies, activeUrl);
        if (channel === 'sf.website' || nextJar.some(c => c.name === 'loginUser' || c.name === 'remember-me')) {
          await sessionStore.saveCookieJar('sf.website', nextJar);
        }
      }
    } else if (channel === 'jd.business') {
      const nextJar = applySetCookies(await sessionStore.getCookieJar('jd.business'), setCookies, activeUrl);
      await sessionStore.saveCookieJar('jd.business', nextJar);
    }
  }

  if (decodeSpec.mode === 'binary_base64') {
    return {
      httpStatus: response.status,
      bodyJson: null,
      bodyText: null,
      bodyBase64,
    };
  }

  // Return strictly sanitized body (zero HTTP headers, zero Tier-1 credential keys, zero echoed local session canaries).
  const canaries = sessionStore && typeof sessionStore.collectSessionCanaries === 'function'
    ? await sessionStore.collectSessionCanaries().catch(() => [])
    : [];
  const cleanJson = decoded.json !== null ? scrubCarrierEchoes(stripForbiddenKeys(decoded.json), canaries) : null;
  const cleanText = decoded.json !== null ? null : (typeof decoded.text === 'string' ? scrubCarrierEchoes(decoded.text, canaries) : decoded.text);
  return {
    httpStatus: response.status,
    bodyJson: cleanJson,
    bodyText: cleanText,
  };
}
