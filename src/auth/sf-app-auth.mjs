import {randomUUID} from 'node:crypto';
import {executeLocalHttpRequest} from '../core/http-exec.mjs';
import {encryptSfAppSecret, sfAppBootstrap, signSfAppRequest} from './sf-app-sign.mjs';

/**
 * sf.app sign-in (Option B-1) and the silent sf.website renew that rides on it.
 * The Worker supplies only declarative request templates and the outer digest;
 * the mobile number, password, member ids and QR token are filled in here and
 * sent only to the carrier.
 */

const codeError = (code, extra = {}) => Object.assign(new Error(code), {code, ...extra});
const CARRIER_HOST = /(^|\.)sf-express\.com$/;
const QR_TOKEN_RE = /^[A-Fa-f0-9]{32}$/;
export const SF_DEVICE_MISMATCH_CODE = '648';
export const SF_SESSION_EXPIRED_CODE = '001';

function normalizeHkMobile(mobile) {
  const phone = String(mobile || '').trim().replace(/^(\+?852)[\s-]*/, '').replace(/[\s-]+/g, '');
  if (!/^\d{8}$/.test(phone)) throw codeError('validation_error', {reason: 'mobile'});
  return phone;
}

export function fillLocalTemplate(template, locals) {
  if (Array.isArray(template)) return template.map(item => fillLocalTemplate(item, locals));
  if (template && typeof template === 'object') {
    const keys = Object.keys(template);
    if (keys.length === 1 && typeof template.$local === 'string') {
      const value = locals[template.$local];
      if (value == null || value === '') throw codeError('sf_app_field_missing', {field: template.$local});
      return String(value);
    }
    return Object.fromEntries(keys.map(key => [key, fillLocalTemplate(template[key], locals)]));
  }
  return template;
}

const readPath = (obj, path) => String(path).split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);

function extractFields(payload, extract = {}) {
  const out = {};
  for (const [name, paths] of Object.entries(extract || {})) {
    for (const path of Array.isArray(paths) ? paths : [paths]) {
      const value = readPath(payload, path);
      if (typeof value === 'string' && value) {
        out[name] = value;
        break;
      }
    }
  }
  return out;
}

async function clearSfAppMemberId(sessions) {
  const prior = await sessions?.getSession?.('sf.app');
  if (!prior || !prior.memberId) return;
  await sessions.saveSession('sf.app', {
    ...prior,
    memberId: null,
    memNo: null,
  });
}

/** One signed sf.app call: Worker template -> local fill -> local sign (bodyMd5 only) -> carrier. */
export async function runSfAppRequest({engine, worker, stage, locals, bootstrap, now = Date.now()}) {
  const {data} = await worker.post('/v1/sf/app/request/prepare', {stage});
  const request = data?.request;
  let host = '';
  try {
    const url = new URL(request?.url);
    host = url.protocol === 'https:' ? url.hostname : '';
  } catch { /* invalid */ }
  if (data?.action !== 'sf_app_request' || !CARRIER_HOST.test(host)) throw codeError('sf_app_request_invalid', {stage});
  const bodyText = JSON.stringify(fillLocalTemplate(request.bodyTemplate || {}, locals));
  const signed = await signSfAppRequest(worker, {bodyText, deviceId: locals.deviceId, now, bootstrap});
  const headers = {
    ...signed.headers,
    ...fillLocalTemplate(request.headerTemplate || {}, locals),
    'Content-Type': request.contentType || 'application/json; charset=utf-8',
  };
  const response = await engine.fetchImpl(request.url, {
    method: 'POST',
    headers,
    body: bodyText,
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch { /* not json */ }
  const success = data.success || {flag: 'success'};
  const ok = Boolean(payload) && payload[success.flag] === true && (success.code === undefined || payload.code === success.code);
  const rawCode = payload?.errorCode ?? payload?.code ?? null;
  const rawMsg = (typeof payload?.errorMessage === 'string' && payload.errorMessage)
    || (typeof payload?.message === 'string' && payload.message)
    || null;
  if (!ok && String(rawCode) === SF_SESSION_EXPIRED_CODE) {
    await clearSfAppMemberId(engine.sessions);
  }
  return {
    ok, stage, httpStatus: response.status, carrierCode: rawCode,
    carrierMessage: rawMsg ? rawMsg.slice(0, 160) : null,
    hasJsonPayload: Boolean(payload && typeof payload === 'object'),
    definiteRejection: Boolean(payload && payload[success.flag] === false),
    fields: payload ? extractFields(payload, data.extract) : {},
  };
}

/**
 * Returns the persisted stable deviceId for sf.app, generating and saving a
 * randomUUID() to sessions/sf.app.json BEFORE login/SMS so retries reuse it.
 */
export async function deviceIdForSf(sessions, explicitDeviceId = null) {
  const prior = await sessions.getSession('sf.app');
  if (typeof explicitDeviceId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(explicitDeviceId)) {
    if (prior?.deviceId !== explicitDeviceId) {
      await sessions.saveSession('sf.app', {...(prior || {}), deviceId: explicitDeviceId});
    }
    return explicitDeviceId;
  }
  if (typeof prior?.deviceId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(prior.deviceId)) {
    return prior.deviceId;
  }
  const generated = randomUUID();
  await sessions.saveSession('sf.app', {...(prior || {}), deviceId: generated});
  return generated;
}

async function ensureMemNo({engine, worker, bootstrap, session, now = Date.now()}) {
  if (session.memNo) return session.memNo;
  const user = await runSfAppRequest({engine, worker, bootstrap, stage: 'query_user', locals: session, now});
  if (!user.ok && String(user.carrierCode) === SF_SESSION_EXPIRED_CODE) {
    throw codeError('sf_app_login_required', {channel: 'sf.website', requiredChannel: 'sf.app', carrierCode: SF_SESSION_EXPIRED_CODE});
  }
  if (!user.ok || !user.fields.memNo) throw codeError('sf_app_member_unavailable', {carrierCode: user.carrierCode});
  await engine.sessions.saveSession('sf.app', {...session, memNo: user.fields.memNo});
  return user.fields.memNo;
}

/**
 * Password sign-in for sf.app. `password` may be a Buffer; the caller zeroes it.
 * Only the encrypted password reaches the carrier and only bodyMd5 the Worker.
 */
export async function loginSfApp({engine, mobile, password, deviceId: fixedDeviceId = null, now = Date.now()}) {
  const phone = normalizeHkMobile(mobile);
  const secret = Buffer.isBuffer(password) ? password.toString('utf8') : String(password || '');
  if (!secret) throw codeError('validation_error', {reason: 'password'});
  const worker = await engine.workerClient();
  const bootstrap = await sfAppBootstrap(worker);
  const deviceId = await deviceIdForSf(engine.sessions, fixedDeviceId);
  const passwordCipher = encryptSfAppSecret(secret, bootstrap.passwordKey);
  const login = await runSfAppRequest({engine, worker, bootstrap, now, stage: 'login_password', locals: {mobile: phone, passwordCipher, deviceId}});
  if (!login.ok || !login.fields.memberId) throw codeError('sf_app_login_rejected', {carrierCode: login.carrierCode, carrierMessage: login.carrierMessage, deviceId});
  const session = {memberId: login.fields.memberId, memNo: login.fields.memNo || null, mobile: phone, deviceId, signedInAt: new Date(now).toISOString(), expiresAt: null};
  await engine.sessions.saveSession('sf.app', session);
  await ensureMemNo({engine, worker, bootstrap, session}).catch(() => null);
  return {state: 'signed_in', channel: 'sf.app', session_expires_at: 'unrecorded'};
}

/** Fetch the declarative captcha widget config for sf.app SMS verification from the Worker. */
export async function sfAppSmsChallenge(engine) {
  const worker = await engine.workerClient();
  const {data} = await worker.post('/v1/sf/app/request/prepare', {stage: 'sms_send'});
  if (!data?.captcha?.captchaId) throw codeError('sf_sms_challenge_unavailable');
  return data.captcha;
}

/**
 * Send an SF HK login SMS code using a human-completed Geetest slider proof (100% local).
 * Distinguishes definite carrier rejection (`payload.success === false` -> throws `sf_sms_rejected`)
 * from transport/non-JSON uncertainty (`state: 'sms_send_uncertain'`) so the portal still opens
 * the SMS input box without auto-resending.
 */
export async function sendSfAppSms({engine, mobile, sliderProof, deviceId: fixedDeviceId = null, now = Date.now()}) {
  const phone = normalizeHkMobile(mobile);
  const gtLotNumber = String(sliderProof?.lot_number || '');
  const gtCaptchaOutput = String(sliderProof?.captcha_output || '');
  const gtPassToken = String(sliderProof?.pass_token || '');
  const gtGenTime = String(sliderProof?.gen_time || '');
  if (!gtLotNumber || !gtCaptchaOutput || !gtPassToken || !gtGenTime) throw codeError('captcha_result_required');
  const worker = await engine.workerClient();
  const bootstrap = await sfAppBootstrap(worker);
  const deviceId = await deviceIdForSf(engine.sessions, fixedDeviceId);
  let sent;
  try {
    sent = await runSfAppRequest({
      engine, worker, bootstrap, now, stage: 'sms_send',
      locals: {mobile: phone, deviceId, gtLotNumber, gtCaptchaOutput, gtPassToken, gtGenTime},
    });
  } catch (err) {
    if (['sf_app_request_invalid', 'sf_app_field_missing', 'sf_app_sign_failed', 'sf_app_bootstrap_invalid'].includes(err?.code)) throw err;
    return {state: 'sms_send_uncertain', deviceId, reason: err?.code || 'transport_error'};
  }
  if (sent.ok) return {state: 'sms_sent', deviceId};
  if (sent.definiteRejection) {
    throw codeError('sf_sms_rejected', {carrierCode: sent.carrierCode, carrierMessage: sent.carrierMessage, deviceId});
  }
  return {state: 'sms_send_uncertain', deviceId, httpStatus: sent.httpStatus, reason: 'non_json_response'};
}

/** Complete sf.app login with the 6-digit SMS code (binds new deviceId on SF). */
export async function loginSfAppSms({engine, mobile, smsCode, deviceId: fixedDeviceId = null, now = Date.now()}) {
  const phone = normalizeHkMobile(mobile);
  const code = (Buffer.isBuffer(smsCode) ? smsCode.toString('utf8') : String(smsCode || '')).trim();
  if (!/^\d{4,8}$/.test(code)) throw codeError('validation_error', {reason: 'sms_code'});
  const worker = await engine.workerClient();
  const bootstrap = await sfAppBootstrap(worker);
  const deviceId = await deviceIdForSf(engine.sessions, fixedDeviceId);
  const login = await runSfAppRequest({engine, worker, bootstrap, now, stage: 'login_sms', locals: {mobile: phone, smsCode: code, deviceId}});
  if (!login.ok || !login.fields.memberId) throw codeError('sf_app_login_rejected', {carrierCode: login.carrierCode, carrierMessage: login.carrierMessage, deviceId});
  const session = {memberId: login.fields.memberId, memNo: login.fields.memNo || null, mobile: phone, deviceId, signedInAt: new Date(now).toISOString(), expiresAt: null};
  await engine.sessions.saveSession('sf.app', session);
  await ensureMemNo({engine, worker, bootstrap, session}).catch(() => null);
  return {state: 'signed_in', channel: 'sf.app', session_expires_at: 'unrecorded'};
}

/**
 * Silent sf.website renew: getqrcode -> qr_scan -> qr_confirm ->
 * loginCheck?rememberMe=true, using the local sf.app member. A missing or
 * expired sf.app session is sf_app_login_required; a carrier refusal leaves
 * the current website cookies untouched.
 */
export async function renewSfWebsite({engine, now: fixedNow = null}) {
  const nowCheck = fixedNow ?? Date.now();
  const sessions = engine.sessions;
  const app = await sessions.getSession('sf.app');
  if (!app?.memberId || !app?.mobile || (Number.isFinite(app.expiresAt) && app.expiresAt <= nowCheck)) {
    throw codeError('sf_app_login_required', {channel: 'sf.website', requiredChannel: 'sf.app'});
  }
  const worker = await engine.workerClient();
  const bootstrap = await sfAppBootstrap(worker);
  const session = {...app, deviceId: app.deviceId || (await deviceIdForSf(sessions))};
  session.memNo = await ensureMemNo({engine, worker, bootstrap, session, now: fixedNow ?? Date.now()});
  try {
    const {data: qrPrep} = await worker.post('/v1/sf/auth/qr/prepare', {stage: 'getqrcode'});
    if (qrPrep?.action !== 'http_request') throw codeError('sf_qr_prepare_invalid');
    await executeLocalHttpRequest(qrPrep.request, {sessionStore: sessions, fetchImpl: engine.fetchImpl});
    const token = sessions.getEphemeral('sf.htmsession');
    if (!QR_TOKEN_RE.test(token || '')) throw codeError('qr_token_required');
    const locals = {...session, qrToken: token.toUpperCase()};
    for (const stage of ['qr_scan', 'qr_confirm']) {
      // Fresh Date.now() per request so each signed SF App call has a distinct timestamp.
      const step = await runSfAppRequest({engine, worker, bootstrap, stage, locals, now: fixedNow ?? Date.now()});
      if (!step.ok && String(step.carrierCode) === SF_SESSION_EXPIRED_CODE) {
        throw codeError('sf_app_login_required', {channel: 'sf.website', requiredChannel: 'sf.app', carrierCode: SF_SESSION_EXPIRED_CODE});
      }
      if (!step.ok) return {state: 'needs_attention', channel: 'sf.website', step: stage, carrierCode: step.carrierCode, carrierMessage: step.carrierMessage};
    }
    const {data: checkPrep} = await worker.post('/v1/sf/auth/qr/prepare', {stage: 'loginCheck'});
    if (checkPrep?.action !== 'http_request') throw codeError('sf_qr_prepare_invalid');
    const check = await executeLocalHttpRequest(checkPrep.request, {sessionStore: sessions, fetchImpl: engine.fetchImpl});
    const status = check.bodyJson?.result?.status;
    const channels = await sessions.assessChannels();
    if (Number(status) !== 3 || !channels['sf.website'].active) {
      return {state: 'needs_attention', channel: 'sf.website', step: 'loginCheck', loginCheckStatus: status ?? null};
    }
    return {state: 'renewed', channel: 'sf.website', session_expires_at: channels['sf.website'].session_expires_at};
  } finally {
    sessions.clearEphemeral('sf.htmsession');
  }
}
