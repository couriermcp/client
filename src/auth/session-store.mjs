import {existsSync} from 'node:fs';
import {mkdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {atomicWriteJson} from '../core/config-store.mjs';
import {runtimePaths} from '../core/paths.mjs';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The five carrier login channels a shop computer can hold. */
export const AUTH_CHANNELS = Object.freeze(['sf.app', 'sf.website', 'jd.app', 'jd.web_send', 'jd.portal']);
export const UNRECORDED = 'unrecorded';

function channelView(state, expiresAt, now, extra = {}) {
  return {
    state,
    active: state === 'active',
    session_expires_at: expiresAt ? new Date(expiresAt).toISOString() : UNRECORDED,
    expiring_soon: Boolean(expiresAt && expiresAt > now && expiresAt - now < DAY_MS),
    ...extra,
  };
}

async function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return fallback;
    throw err;
  }
}

export class LocalSessionStore {
  constructor(dataDir) {
    this.paths = runtimePaths(dataDir);
    this.ephemeral = new Map();
  }

  fileFor(channel) {
    const safe = String(channel || '').replace(/[^a-z0-9._-]/gi, '_');
    return join(this.paths.sessionsDir, `${safe}.json`);
  }

  setEphemeral(key, value) {
    this.ephemeral.set(key, value);
  }

  getEphemeral(key) {
    return this.ephemeral.get(key) || null;
  }

  clearEphemeral(key) {
    this.ephemeral.delete(key);
  }

  async getSession(channel) {
    return readJsonSafe(this.fileFor(channel), null);
  }

  async saveSession(channel, data) {
    await mkdir(this.paths.sessionsDir, {recursive: true, mode: 0o700});
    const record = {...data, updatedAt: new Date().toISOString()};
    await atomicWriteJson(this.fileFor(channel), record, 0o600);
    return record;
  }

  async getCookieJar(channel) {
    const rec = await this.getSession(channel);
    return Array.isArray(rec?.cookies) ? rec.cookies : [];
  }

  async saveCookieJar(channel, cookies) {
    const prev = (await this.getSession(channel)) || {};
    return this.saveSession(channel, {...prev, cookies});
  }

  /**
   * Collects all currently stored secret strings so the Egress Credential Firewall
   * can guarantee zero active session values ever leak to the stateless Worker.
   * Bare 8-15 digit phone numbers (e.g. SF's loginUser=<mobile>) are excluded as raw
   * substring canaries because legitimate sender/recipient phones contain them;
   * egress-guard's COOKIE_ASSIGNMENT regex still blocks any `loginUser=...` leak.
   */
  async collectSessionCanaries() {
    const out = [];
    const BARE_DIGITS = /^\d{8,15}$/;
    const pushCanary = val => {
      if (typeof val === 'string' && val.length >= 8 && !BARE_DIGITS.test(val)) out.push(val);
    };
    for (const v of this.ephemeral.values()) {
      pushCanary(v);
    }
    const channels = ['sf.website', 'sf.app', 'jd.app', 'jd.business'];
    for (const ch of channels) {
      const rec = await this.getSession(ch);
      if (!rec) continue;
      for (const field of ['a2', 'pin', 'wjmpkey', 'token', 'memberId', 'memNo']) {
        pushCanary(rec[field]);
      }
      for (const c of rec.cookies || []) {
        pushCanary(c?.value);
      }
    }
    return out;
  }

  async assessStatus(now = Date.now()) {
    const sfJar = await this.getCookieJar('sf.website');
    const sfLogin = sfJar.find(c => c.name === 'loginUser' && c.value);
    const sfRemember = sfJar.find(c => c.name === 'remember-me' && c.value);
    const sfExpiryTimes = [sfLogin?.expires, sfRemember?.expires].filter(v => Number.isFinite(v));
    const sfExpiresAt = sfExpiryTimes.length ? Math.min(...sfExpiryTimes) : null;
    const sfFresh = Boolean(sfLogin) && (sfExpiresAt == null || sfExpiresAt > now);

    const jdApp = await this.getSession('jd.app');
    const jdBiz = await this.getCookieJar('jd.business');
    const jdAppFresh = Boolean(jdApp?.a2) && (!jdApp.expiresAt || jdApp.expiresAt > now);

    return {
      sf: {
        website: {
          state: !sfLogin ? 'signed_out' : sfFresh ? 'active' : 'expired',
          session_expires_at: sfExpiresAt ? new Date(sfExpiresAt).toISOString() : null,
          expiring_soon: Boolean(sfExpiresAt && sfExpiresAt > now && sfExpiresAt - now < 24 * 60 * 60 * 1000),
          expected_ttl_days: SEVEN_DAYS_MS / (24 * 60 * 60 * 1000),
        },
      },
      jd: {
        app: {
          state: !jdApp?.a2 ? 'signed_out' : jdAppFresh ? 'active' : 'expired',
          session_expires_at: jdApp?.expiresAt ? new Date(jdApp.expiresAt).toISOString() : null,
          business_cookies_present: jdBiz.length > 0,
        },
      },
    };
  }

  /** Non-secret marker for the Chrome-profile channels (jd.web_send, jd.portal). */
  async markBrowserChannel(channel, state, now = Date.now()) {
    if (channel !== 'jd.web_send' && channel !== 'jd.portal') throw Object.assign(new Error('unknown_channel'), {code: 'validation_error'});
    return this.saveSession(channel, {state, verifiedAt: new Date(now).toISOString()});
  }

  /**
   * All five channels with session_expires_at (ISO) or "unrecorded" when the
   * carrier never told us. Booleans and dates only: safe for remote status.
   */
  async assessChannels(now = Date.now()) {
    const sfJar = await this.getCookieJar('sf.website');
    const login = sfJar.find(c => c.name === 'loginUser' && c.value);
    const remember = sfJar.find(c => c.name === 'remember-me' && c.value);
    const sfExpiryTimes = [login?.expires, remember?.expires].filter(v => Number.isFinite(v));
    const sfExpires = sfExpiryTimes.length ? Math.min(...sfExpiryTimes) : null;
    const sfState = !login ? 'signed_out' : sfExpires == null || sfExpires > now ? 'active' : 'expired';

    const sfApp = await this.getSession('sf.app');
    const sfAppExpires = Number.isFinite(sfApp?.expiresAt) ? sfApp.expiresAt : null;
    const sfAppState = !sfApp?.memberId ? 'signed_out' : sfAppExpires == null || sfAppExpires > now ? 'active' : 'expired';

    const jdApp = await this.getSession('jd.app');
    const jdAppState = !jdApp?.a2 ? 'signed_out' : !jdApp.expiresAt || jdApp.expiresAt > now ? 'active' : 'expired';

    const browser = async (channel, profileDir) => {
      const marker = await this.getSession(channel);
      const profilePresent = existsSync(profileDir);
      const state = marker?.state === 'signed_in' && profilePresent ? 'active' : marker?.state === 'signed_out' ? 'expired' : 'signed_out';
      return channelView(state, null, now, {profile_present: profilePresent, verified_at: marker?.verifiedAt || null});
    };

    return {
      'sf.app': channelView(sfAppState, sfAppExpires, now),
      'sf.website': channelView(sfState, sfExpires, now, {expected_ttl_days: SEVEN_DAYS_MS / DAY_MS}),
      'jd.app': channelView(jdAppState, jdApp?.expiresAt || null, now),
      'jd.web_send': await browser('jd.web_send', this.paths.chromeSendProfile),
      'jd.portal': await browser('jd.portal', this.paths.chromePortalProfile),
    };
  }
}
