import {startLocalActionPortal} from './portal.mjs';
import {executeLocalHttpRequest, applySetCookies} from '../core/http-exec.mjs';

/**
 * SF Express HK Website Login (100% Local Credential Custody).
 * Primary: Official SF Website QR Scan via Local Action Portal (Worker only signs
 * public getqrcode/loginCheck headers; HTMSESSION & member cookies stay strictly local).
 * Fallback: Direct cookie ingestion from visible local Chrome login on hk.sf-express.com.
 */
export async function startSfQrLogin({engine, onPortalReady = null, pollTimeoutMs = 5 * 60 * 1000} = {}) {
  const worker = await engine.workerClient();
  const {data: qrPrep} = await worker.post('/v1/sf/auth/qr/prepare', {stage: 'getqrcode'});
  if (qrPrep.action !== 'http_request') {
    throw new Error('unexpected_sf_qr_prepare_action');
  }

  // Execute getqrcode locally so HTMSESSION cookie stays strictly in local ephemeral memory.
  const qrResp = await executeLocalHttpRequest(qrPrep.request, {
    sessionStore: engine.sessions,
    fetchImpl: engine.fetchImpl,
  });

  const qrImage = qrResp.bodyBase64 || qrResp.bodyJson?.result?.qrCode || qrResp.bodyJson?.obj?.qrCode || '';
  const qrDataUrl = qrImage && !qrImage.startsWith('data:')
    ? `data:image/png;base64,${qrImage}`
    : qrImage;

  const portal = await startLocalActionPortal({
    title: 'CourierMCP — SF Express HK QR Login',
    mode: 'sf_qr',
    qrDataUrl,
    timeoutMs: pollTimeoutMs,
    onPoll: async () => {
      const {data: checkPrep} = await worker.post('/v1/sf/auth/qr/prepare', {stage: 'loginCheck'});
      const checkResp = await executeLocalHttpRequest(checkPrep.request, {
        sessionStore: engine.sessions,
        fetchImpl: engine.fetchImpl,
      });
      const result = checkResp.bodyJson?.result || {};
      const jar = await engine.sessions.getCookieJar('sf.website');
      const hasMember = jar.some(c => c.name === 'loginUser' && c.value);
      if (hasMember || result.status === 3 || result.status === '3') {
        engine.sessions.clearEphemeral('sf.htmsession');
        return {done: true, message: 'SF Express Hong Kong session saved locally (~7-day validity).'};
      }
      return {done: false, status: result.status ?? 'waiting'};
    },
  });

  if (onPortalReady) await onPortalReady(portal);
  return portal;
}

/**
 * Fallback helper: ingest SF website cookies exported/captured from a local Chrome session.
 */
export async function ingestSfWebsiteCookies({sessionStore, setCookieHeaders = [], origin = 'https://hk.sf-express.com'}) {
  const current = await sessionStore.getCookieJar('sf.website');
  const next = applySetCookies(current, setCookieHeaders, origin);
  const hasLogin = next.some(c => c.name === 'loginUser' && c.value);
  if (!hasLogin) {
    const err = new Error('sf_member_cookie_missing');
    err.code = 'sf_member_cookie_missing';
    throw err;
  }
  await sessionStore.saveCookieJar('sf.website', next);
  return {saved: true, cookieCount: next.length};
}
