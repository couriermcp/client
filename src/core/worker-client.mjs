import {createHash, verify as cryptoVerify} from 'node:crypto';
import {CLIENT_CAPABILITIES, CLIENT_VERSION} from './config-store.mjs';
import {assertCleanWorkerEgress} from './egress-guard.mjs';

export function computeShopFingerprint(config) {
  const sfId = String(config?.sf?.monthlyAccount || '').trim();
  const jdId = String(config?.jd?.monthlyAccount || '').trim();
  const salt = String(config?.shopSalt || 'default');
  if (!sfId && !jdId) return '';
  return createHash('sha256').update(`${salt}|sf:${sfId}|jd:${jdId}`).digest('hex').slice(0, 32);
}

/**
 * Verifies an offline Ed25519 signature over a JSON payload (e.g., narrow web selector config).
 */
export function verifyEd25519Payload(canonicalText, signatureBase64, publicKeyPem) {
  if (!canonicalText || !signatureBase64 || !publicKeyPem) return false;
  try {
    return cryptoVerify(
      null,
      Buffer.from(canonicalText, 'utf8'),
      publicKeyPem,
      Buffer.from(signatureBase64, 'base64'),
    );
  } catch {
    return false;
  }
}

export class WorkerClient {
  constructor({config, getSessionCanaries = () => [], fetchImpl = fetch} = {}) {
    this.config = config;
    this.getSessionCanaries = getSessionCanaries;
    this.fetchImpl = fetchImpl;
    this.lastNotice = null;
    this.lastPlan = null;
  }

  baseUrl() {
    return String(this.config.apiUrl || 'https://api.couriermcp.com').replace(/\/+$/, '');
  }

  async request(method, path, body = null, {requireKey = true} = {}) {
    const headers = {
      'Accept': 'application/json',
      'X-CourierMCP-Client-Version': CLIENT_VERSION,
      'X-CourierMCP-Capabilities': CLIENT_CAPABILITIES.join(','),
    };
    if (body !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    if (requireKey && this.config.apiKey) {
      headers['X-CourierMCP-Key'] = this.config.apiKey;
    }
    const shopFp = computeShopFingerprint(this.config);
    if (shopFp) {
      headers['X-CourierMCP-Shop-Fingerprint'] = shopFp;
    }

    // Hard security gate: guarantees zero Tier-1 credentials ever leave this machine.
    const canaries = await this.getSessionCanaries();
    assertCleanWorkerEgress({headers, body, sessionCanaries: canaries});

    const url = `${this.baseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
    });

    const notice = res.headers?.get?.('x-couriermcp-notice') || null;
    const plan = res.headers?.get?.('x-couriermcp-plan') || null;
    const minClient = res.headers?.get?.('x-couriermcp-min-client') || null;
    if (notice) this.lastNotice = notice;
    if (plan) this.lastPlan = plan;

    const text = await res.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = {ok: false, error: {code: 'invalid_worker_response', message: text.slice(0, 200)}};
    }

    if (!res.ok || payload?.ok === false) {
      const errInfo = payload?.error || {};
      const err = new Error(errInfo.message || `worker_http_${res.status}`);
      err.code = errInfo.code || (res.status === 402 ? 'subscription_required' : res.status === 426 ? 'client_upgrade_required' : `worker_http_${res.status}`);
      err.httpStatus = res.status;
      err.upgradeUrl = errInfo.upgradeUrl || null;
      err.manageUrl = errInfo.manageUrl || null;
      err.retryable = Boolean(errInfo.retryable);
      err.minClient = minClient;
      err.notice = notice;
      throw err;
    }

    return {
      status: res.status,
      notice,
      plan,
      minClient,
      data: payload,
    };
  }

  health() {
    return this.request('GET', '/health', null, {requireKey: false});
  }

  post(path, body, options = {}) {
    return this.request('POST', path, body, options);
  }
}
