import {saveConfig} from '../core/config-store.mjs';

/**
 * Browser Device Flow for obtaining a CourierMCP API key (`cmcp_live_...`).
 * Keeps the API key strictly out of AI agent chat transcripts and terminal argv.
 */
export async function startDeviceLogin({workerClient}) {
  const {data} = await workerClient.post('/v1/auth/device/start', {
    clientType: 'cli',
  }, {requireKey: false});
  return data.result || data;
}

export async function pollDeviceLogin({workerClient, deviceCode, config, dataDir, maxAttempts = 60, intervalMs = 5000}) {
  let waitMs = Math.max(1000, Number(intervalMs) || 5000);
  for (let i = 0; i < maxAttempts; i++) {
    let data;
    try {
      ({data} = await workerClient.post('/v1/auth/device/poll', {deviceCode}, {requireKey: false}));
    } catch (err) {
      if (err?.httpStatus === 429 || err?.code === 'rate_limited') {
        waitMs = Math.min(15000, Math.max(waitMs, 5000) + 2000);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
    const res = data.result || data;
    const issuedKey = res.key || res.apiKey;
    if ((res.status === 'issued' || res.status === 'approved') && issuedKey) {
      const updated = {...config, apiKey: issuedKey};
      await saveConfig(updated, dataDir);
      return {
        approved: true,
        keyHint: `${issuedKey.slice(0, 12)}...`,
        plan: res.plan || 'beta_free',
        shopId: res.shopId || null,
      };
    }
    if (res.status === 'expired' || res.status === 'expired_token' || res.status === 'denied') {
      const err = new Error(`device_auth_${res.status}`);
      err.code = `device_auth_${res.status}`;
      throw err;
    }
    if (Number.isFinite(res.interval) && res.interval >= 1) {
      waitMs = Math.max(waitMs, res.interval * 1000);
    }
    await new Promise(r => setTimeout(r, waitMs));
  }
  const err = new Error('device_auth_timeout');
  err.code = 'device_auth_timeout';
  throw err;
}
