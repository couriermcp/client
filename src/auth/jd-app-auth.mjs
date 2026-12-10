import {randomUUID} from 'node:crypto';
import {applySetCookies, formatCookieHeader} from '../core/http-exec.mjs';
import {buildBusinessJumpUrl, extractResponseTlvs, sealLocalPacket} from '../core/packet-sealer.mjs';
import {UNRECORDED} from './session-store.mjs';

/**
 * Full JD App native binary auth + business cookie handoff (100% local credentials).
 * All protocol framing, JCap widget settings, and handoff allowlists come declaratively
 * from the stateless Worker (/v1/jd/auth/bootstrap, /v1/jd/auth/prepare, /v1/jd/auth/parse).
 * Passwords, verifyTokens, a2 tokens, PINs, jumpTokens, and business cookies NEVER leave this PC.
 */

const codeError = (code, extra = {}) => Object.assign(new Error(code), {code, ...extra});

function hostAllowed(url, allowedDomains = []) {
  if (!url || url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  return (allowedDomains || []).some(raw => {
    const dom = String(raw || '').replace(/^\./, '').toLowerCase();
    return Boolean(dom) && (host === dom || host.endsWith(`.${dom}`));
  });
}

/** Fetches declarative bootstrap config (profile defaults, GUID fields, JCap config, handoffSpec). */
export async function jdAppBootstrap(engine) {
  const worker = await engine.workerClient();
  const {data} = await worker.post('/v1/jd/auth/bootstrap', {});
  if (!data?.ok) throw codeError('jd_bootstrap_unavailable');
  return data;
}

/**
 * Loads or initializes the stable Android profile + monotonic sequence stored in sessions/jd.app.json.
 */
export async function ensureJdAppProfile(engine, {bootstrap = null} = {}) {
  const prior = (await engine.sessions.getSession('jd.app')) || {};
  const existingProfile = prior.profile && typeof prior.profile === 'object' ? prior.profile : null;
  let boot = bootstrap;
  let profile = existingProfile;

  if (!profile?.uuid || !profile?.guidVersionHex || !profile?.guidHex) {
    boot = boot || (await jdAppBootstrap(engine));
    profile = {
      ...(boot.profileDefaults || {}),
      ...(existingProfile || {}),
      uuid: existingProfile?.uuid || randomUUID(),
      guidVersionHex: existingProfile?.guidVersionHex || boot.guidVersionHex,
      guidHex: existingProfile?.guidHex || boot.guidHex,
    };
  }

  const sequence = Number.isInteger(prior.sequence) && prior.sequence >= 0 ? prior.sequence : 0;
  if (!existingProfile?.uuid || !existingProfile?.guidVersionHex || !existingProfile?.guidHex || prior.sequence !== sequence) {
    await engine.sessions.saveSession('jd.app', {...prior, profile, sequence});
  }
  return {profile, sequence, bootstrap: boot};
}

async function allocateSequence(engine, {explicitSequence = null, profile = null} = {}) {
  const prior = (await engine.sessions.getSession('jd.app')) || {};
  const base = Number.isInteger(explicitSequence) && explicitSequence >= 0
    ? explicitSequence
    : (Number.isInteger(prior.sequence) && prior.sequence >= 0 ? prior.sequence : 0);
  const next = base + 1;
  await engine.sessions.saveSession('jd.app', {
    ...prior,
    ...(profile ? {profile} : {}),
    sequence: next,
  });
  return next;
}

async function exchangeJdFrame({engine, worker, preparePayload, localSecrets = {}, timeoutMs = 20000}) {
  const {data} = await worker.post('/v1/jd/auth/prepare', preparePayload);
  if (data?.action !== 'packet_seal' || !data?.seal?.targetUrl) {
    throw codeError('jd_auth_prepare_invalid', {stage: preparePayload.stage});
  }
  const sealed = sealLocalPacket(data.seal, localSecrets);
  let resp;
  try {
    resp = await engine.fetchImpl(data.seal.targetUrl, {
      method: 'POST',
      headers: data.seal.headers || {'Content-Type': 'application/x-www-form-urlencoded'},
      body: sealed.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw codeError('jd_auth_transport_failed', {stage: preparePayload.stage, detail: err?.message || 'fetch_failed'});
  }
  if (resp.status !== 200) {
    throw codeError('jd_auth_transport_failed', {stage: preparePayload.stage, httpStatus: resp.status});
  }
  const rawText = await resp.text();
  let decrypted;
  let parsed;
  try {
    decrypted = sealed.decodeResponse(rawText);
    parsed = extractResponseTlvs(decrypted, data.expect || null);
  } catch (err) {
    throw codeError('jd_auth_response_invalid', {stage: preparePayload.stage, detail: err?.message || 'decode_failed'});
  }
  return {...parsed, prepareData: data};
}

/**
 * Step 1: Preflight check (39/2) to determine whether JD requires a JCap challenge.
 */
export async function preflightJdApp({engine, username, profile = null, sequence = null} = {}) {
  const account = String(username || '').trim();
  if (!account) throw codeError('validation_error', {reason: 'username'});
  const ensured = profile ? {profile, sequence: sequence ?? 0, bootstrap: null} : await ensureJdAppProfile(engine);
  const activeProfile = ensured.profile;
  const seq = await allocateSequence(engine, {explicitSequence: sequence, profile: activeProfile});
  const worker = await engine.workerClient();

  const {nonSecret} = await exchangeJdFrame({
    engine,
    worker,
    preparePayload: {stage: 'preflight', sequence: seq, username: account, profile: activeProfile},
  });

  const {data: parseRes} = await worker.post('/v1/jd/auth/parse', {
    stage: 'preflight',
    status: nonSecret,
  });
  const parsed = parseRes?.result || parseRes || {};

  if (parsed.state === 'challenge_required' || (nonSecret.status !== 0 && nonSecret.sid)) {
    let jcap = parsed.jcap || ensured.bootstrap?.jcap || null;
    if (!jcap) {
      const boot = await jdAppBootstrap(engine).catch(() => null);
      jcap = boot?.jcap || null;
    }
    return {
      state: 'challenge_required',
      sid: nonSecret.sid || parsed.sid || null,
      jcap,
      profile: activeProfile,
      sequence: seq,
    };
  }
  if (nonSecret.status === 0 || parsed.state === 'ok') {
    return {state: 'ok', profile: activeProfile, sequence: seq};
  }
  throw codeError('jd_app_login_rejected', {status: nonSecret.status});
}

/**
 * Step 2: Password login (39/3), optionally carrying a JCap challenge {sid, verifyToken}.
 */
export async function loginJdApp({engine, username, passwordBuf, profile = null, sequence = null, challenge = null, now = Date.now()} = {}) {
  const account = String(username || '').trim();
  if (!account) throw codeError('validation_error', {reason: 'username'});
  if (!passwordBuf || (Buffer.isBuffer(passwordBuf) ? passwordBuf.length === 0 : !String(passwordBuf))) {
    throw codeError('validation_error', {reason: 'password'});
  }
  if (challenge && (!challenge.sid || !challenge.verifyToken)) {
    throw codeError('captcha_result_required');
  }
  const ensured = profile ? {profile, sequence: sequence ?? 0} : await ensureJdAppProfile(engine);
  const activeProfile = ensured.profile;
  const seq = await allocateSequence(engine, {explicitSequence: sequence, profile: activeProfile});
  const worker = await engine.workerClient();

  const preparePayload = {
    stage: 'login',
    sequence: seq,
    username: account,
    profile: activeProfile,
    challenge: Boolean(challenge),
    ...(challenge?.sid ? {sid: challenge.sid} : {}),
  };
  const localSecrets = {
    username: account,
    password: passwordBuf,
    ...(challenge?.verifyToken ? {verifyToken: challenge.verifyToken} : {}),
  };

  const {localSecrets: extracted, nonSecret} = await exchangeJdFrame({
    engine,
    worker,
    preparePayload,
    localSecrets,
  });

  await worker.post('/v1/jd/auth/parse', {
    stage: 'login',
    status: nonSecret,
  }).catch(() => null);

  if (nonSecret.status !== 0 || !extracted.a2) {
    throw codeError('jd_app_login_rejected', {status: nonSecret.status});
  }

  const prior = (await engine.sessions.getSession('jd.app')) || {};
  const pin = extracted.pin || prior.pin || '';
  const refreshAt = nonSecret.refreshSec ? now + nonSecret.refreshSec * 1000 : null;
  const expiresAt = nonSecret.expireSec ? now + nonSecret.expireSec * 1000 : null;

  await engine.sessions.saveSession('jd.app', {
    ...prior,
    a2: extracted.a2,
    pin,
    profile: activeProfile,
    sequence: seq,
    refreshAt,
    expiresAt,
    signedInAt: new Date(now).toISOString(),
  });

  return {
    state: 'signed_in',
    channel: 'jd.app',
    refreshAt,
    expiresAt,
    session_expires_at: expiresAt ? new Date(expiresAt).toISOString() : UNRECORDED,
  };
}

/**
 * Step 3: Business cookie handoff (2/9) -> local wjmpkey construction -> redirect chain
 * strictly within handoffSpec.allowedDomains -> saves domain-scoped cookies to sessions/jd.business.json.
 */
export async function jumpJdBusiness({engine, destination = null, now = Date.now(), maxHops = 10} = {}) {
  const session = await engine.sessions.getSession('jd.app');
  if (!session?.a2 || !session?.pin) {
    throw codeError('jd_app_login_required', {channel: 'jd.app'});
  }
  const ensured = await ensureJdAppProfile(engine);
  const activeProfile = ensured.profile;
  const seq = await allocateSequence(engine, {profile: activeProfile});
  const worker = await engine.workerClient();

  const {localSecrets: extracted, nonSecret, prepareData} = await exchangeJdFrame({
    engine,
    worker,
    preparePayload: {
      stage: 'jump',
      sequence: seq,
      profile: activeProfile,
      ...(destination ? {destination} : {}),
    },
    localSecrets: {a2: session.a2, pin: session.pin},
  });

  if (nonSecret.status !== 0) {
    throw codeError('jd_business_handoff_rejected', {status: nonSecret.status});
  }

  let handoffSpec = prepareData.handoffSpec || ensured.bootstrap?.handoffSpec || null;
  if (!handoffSpec) {
    const boot = await jdAppBootstrap(engine);
    handoffSpec = boot.handoffSpec;
  }
  const effectiveSpec = destination ? {...handoffSpec, destination} : handoffSpec;
  const built = buildBusinessJumpUrl({
    jumpUrl: extracted.jumpUrl,
    jumpToken: extracted.jumpToken,
    pin: session.pin,
    handoffSpec: effectiveSpec,
  });

  const allowedDomains = effectiveSpec.allowedDomains || [];
  let url = new URL(built.toUrl);
  let jar = [];
  let complete = false;

  for (let hop = 0; hop < maxHops; hop++) {
    if (!hostAllowed(url, allowedDomains)) {
      throw codeError('unexpected_handoff', {host: url.hostname});
    }
    const headers = {};
    const cookie = formatCookieHeader(jar, url, now);
    if (cookie) headers.Cookie = cookie;
    if (effectiveSpec.userAgent) headers['User-Agent'] = effectiveSpec.userAgent;
    const response = await engine.fetchImpl(url.href, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });
    const setCookies = typeof response.headers?.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    if (setCookies.length) {
      jar = applySetCookies(jar, setCookies, url, {allowedDomains, now});
    }
    const location = response.headers?.get?.('location');
    await response.body?.cancel?.().catch?.(() => {});
    if (response.status >= 300 && response.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    if (response.status !== 200) {
      throw codeError('handoff_rejected', {httpStatus: response.status});
    }
    complete = true;
    break;
  }

  if (!complete || !jar.length) {
    throw codeError('business_session_unavailable');
  }

  await engine.sessions.saveCookieJar('jd.business', jar);
  return {state: 'ready', channel: 'jd.business', cookieCount: jar.length};
}

/**
 * Silent A2 token refresh (3/2).
 * - Preserves existing `pin` and `profile` when carrier omits TLV 16.
 * - Clears saved token ONLY on explicit carrier replyCode !== 0 (or hard expiry).
 * - Preserves saved session on transport error (returns `session_unverified`).
 */
export async function refreshJdApp({engine, force = false, now = Date.now()} = {}) {
  const session = await engine.sessions.getSession('jd.app');
  if (!session?.a2 || !session?.pin) {
    return {state: 'login_required', channel: 'jd.app', code: 'jd_app_login_required'};
  }
  if (Number.isFinite(session.expiresAt) && now >= session.expiresAt) {
    await engine.sessions.saveSession('jd.app', {
      ...session,
      a2: null,
      refreshAt: null,
      expiresAt: null,
    });
    return {state: 'login_required', channel: 'jd.app', code: 'jd_app_login_required'};
  }
  if (!force && Number.isFinite(session.refreshAt) && now < session.refreshAt) {
    return {
      state: 'session_valid',
      channel: 'jd.app',
      session_expires_at: session.expiresAt ? new Date(session.expiresAt).toISOString() : UNRECORDED,
    };
  }

  const ensured = await ensureJdAppProfile(engine);
  const activeProfile = ensured.profile;
  const seq = await allocateSequence(engine, {profile: activeProfile});
  const worker = await engine.workerClient();

  let exchanged;
  try {
    exchanged = await exchangeJdFrame({
      engine,
      worker,
      preparePayload: {stage: 'refresh', sequence: seq, profile: activeProfile},
      localSecrets: {a2: session.a2, pin: session.pin},
    });
  } catch (err) {
    // Transport or network error does not prove token invalidation: preserve saved session.
    return {
      state: 'session_unverified',
      channel: 'jd.app',
      reason: err?.code || 'transport_error',
    };
  }

  const {localSecrets: extracted, nonSecret} = exchanged;
  if (nonSecret.status !== 0) {
    // Explicit carrier rejection: clear A2 while retaining profile & sequence.
    await engine.sessions.saveSession('jd.app', {
      ...session,
      a2: null,
      refreshAt: null,
      expiresAt: null,
      profile: activeProfile,
      sequence: seq,
    });
    return {state: 'login_required', channel: 'jd.app', code: 'jd_app_login_required', status: nonSecret.status};
  }

  if (!extracted.a2) {
    return {state: 'session_unverified', channel: 'jd.app', reason: 'incomplete_refresh'};
  }

  const refreshAt = nonSecret.refreshSec ? now + nonSecret.refreshSec * 1000 : session.refreshAt;
  const expiresAt = nonSecret.expireSec ? now + nonSecret.expireSec * 1000 : session.expiresAt;
  await engine.sessions.saveSession('jd.app', {
    ...session,
    a2: extracted.a2,
    pin: extracted.pin || session.pin,
    profile: activeProfile,
    sequence: seq,
    refreshAt,
    expiresAt,
  });

  return {
    state: 'renewed',
    channel: 'jd.app',
    session_expires_at: expiresAt ? new Date(expiresAt).toISOString() : UNRECORDED,
  };
}

/**
 * Ensures jd.app is fresh (auto-refreshing if now >= refreshAt) and jd.business
 * has live cookies (running jumpJdBusiness if missing or expired).
 */
export async function ensureJdBusinessSession({engine, now = Date.now()} = {}) {
  const session = await engine.sessions.getSession('jd.app');
  if (!session?.a2) {
    throw codeError('jd_app_login_required', {channel: 'jd.app'});
  }
  if (Number.isFinite(session.expiresAt) && now >= session.expiresAt) {
    throw codeError('jd_app_login_required', {channel: 'jd.app'});
  }
  if (Number.isFinite(session.refreshAt) && now >= session.refreshAt) {
    const refreshed = await refreshJdApp({engine, now});
    if (refreshed.state === 'login_required') {
      throw codeError('jd_app_login_required', {channel: 'jd.app'});
    }
  }
  const bizJar = await engine.sessions.getCookieJar('jd.business');
  const hasLiveBizCookies = Boolean(formatCookieHeader(bizJar, now));
  if (!hasLiveBizCookies) {
    await jumpJdBusiness({engine, now});
  }
  return {state: 'ready', channel: 'jd.business'};
}
