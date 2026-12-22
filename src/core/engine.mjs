import {randomBytes} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {BatchStore, LOCAL_SCOPE, PRINT_MODES, canonical, codeError, maskName, queueHash, sha256Hex, visibleItems} from './batch-store.mjs';
import {applyConfigSet, loadConfig, maskedConfigView, saveConfig} from './config-store.mjs';
import {executeLocalHttpRequest} from './http-exec.mjs';
import {acquireRefreshedLock, withLocalLock} from './locks.mjs';
import {extractResponseTlvs, sealLocalPacket} from './packet-sealer.mjs';
import {ProductsStore} from './products-store.mjs';
import {looksLikeSfPickupForJd, normalizeSfPointCode} from './sf-points-guard.mjs';
import {LocalSafetyStore, isPendingPreview, jobKey, recoverInterruptedJobs} from './store.mjs';
import {WorkerClient} from './worker-client.mjs';
import {createActionManager} from '../auth/action-manager.mjs';
import {ensureJdBusinessSession as ensureJdBusinessAuth, jumpJdBusiness, refreshJdApp} from '../auth/jd-app-auth.mjs';
import {AUTH_CHANNELS, LocalSessionStore} from '../auth/session-store.mjs';
import {renewSfWebsite} from '../auth/sf-app-auth.mjs';
import {APP_CHANNEL, JdWebChannel, PORTAL_CHANNEL, WEB_CHANNEL, resolveJdBookChannel, trackFirst} from '../carriers/jd-web.mjs';
import {JdPortal} from '../carriers/jd-portal.mjs';
import {PrintJournal} from '../print/paper-guard.mjs';
import {createHalfPagePrinter} from '../print/pipeline.mjs';
import {detectDefaultPrinter} from '../print/spooler.mjs';
import {setupEnsureDeps} from '../setup/ensure-deps.mjs';
import {evaluateUpdateState} from '../setup/update.mjs';

const MAX_STEP_LOOP = 16;
const JD_LABEL_SESSION_MAX = 20;
const BOOKED_ITEM_STATES = new Set(['booked', 'book_uncertain']);
const BLOCKED_PREPARE_STATES = new Set([
  'needs_web_address',
  'needs_slot',
  'needs_product',
  'district_unresolved',
  'address_unresolved',
  'slot_unavailable',
  'product_unavailable',
  'prepare_failed',
  'unknown_pickup_point',
  'pickup_point_invalid',
  'ambiguous_pickup_point',
  'pickup_point_mismatch',
  'pickup_point_unroutable',
]);
const WEB_PAGE_STOPS = new Set([
  'web_page_changed',
  'session_expired',
  'send_session_expired',
  'web_order_type_mismatch',
  'page_timeout',
  'signed_out',
  'captcha_required',
]);

const SF_PAY_ALIASES = Object.freeze({
  sender: 'sender',
  '1': 'sender',
  '寄付': 'sender',
  '寄付現結': 'sender',
  '寄付现结': 'sender',
  '現結': 'sender',
  '现结': 'sender',
  cash: 'sender',
  receiver: 'receiver',
  '2': 'receiver',
  '到付': 'receiver',
  '收方付': 'receiver',
  monthly: 'monthly',
  '4': 'monthly',
  '寄付月結': 'monthly',
  '寄付月结': 'monthly',
  '月結': 'monthly',
  '月结': 'monthly',
});

const JD_PAY_ALIASES = Object.freeze({
  sender: 'sender',
  monthly: 'monthly',
  '4': 'monthly',
  '寄付': 'monthly',
  '寄付月結': 'monthly',
  '寄付月结': 'monthly',
  '月結': 'monthly',
  '月结': 'monthly',
  cash: 'cash',
  '1': 'cash',
  '寄付現結': 'cash',
  '寄付现结': 'cash',
  '現結': 'cash',
  '现结': 'cash',
  receiver: 'receiver',
  '2': 'receiver',
  '到付': 'receiver',
  '收方付': 'receiver',
});

function normalizePartyPhone(party) {
  if (!party || typeof party !== 'object') return party;
  const out = {...party};
  if ((!out.phone || !String(out.phone).trim()) && out.mobile && String(out.mobile).trim()) {
    out.phone = String(out.mobile).trim();
  }
  return out;
}

function normalizePayMethodInput(carrier, payMethod, paymentWayCode, fallback) {
  const table = carrier === 'sf' ? SF_PAY_ALIASES : JD_PAY_ALIASES;
  const raw = payMethod != null && String(payMethod).trim() !== ''
    ? String(payMethod).trim()
    : paymentWayCode != null && String(paymentWayCode).trim() !== ''
      ? String(paymentWayCode).trim()
      : String(fallback || 'sender').trim();
  return table[raw] || table[raw.toLowerCase()] || raw;
}

function mintSfAutoReference() {
  return `SF-AUTO-${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

export function quoteAmountHkd(quote) {
  if (quote == null || quote.amountHkd == null || quote.amountHkd === '') return null;
  const amount = Number(quote.amountHkd);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

/**
 * Shared Local Courier Engine used by ALL 4 adapters:
 * - MCP Server (stdio + loopback Streamable HTTP)
 * - Local REST API (/api/v1/*)
 * - CLI (--json)
 * - Web Order Helper (/desk)
 */
export class CourierEngine {
  constructor({dataDir, config = null, fetchImpl = fetch, workerFetchImpl = null, jdWeb = null, jdPortal = null, printer = null, actions = null} = {}) {
    this.dataDir = dataDir;
    this.root = dataDir;
    this._configOverride = config;
    this.fetchImpl = fetchImpl;
    this.workerFetchImpl = workerFetchImpl || fetchImpl;
    this.sessions = new LocalSessionStore(dataDir);
    this.safety = new LocalSafetyStore(dataDir);
    this.products = new ProductsStore(dataDir);
    this.batch = new BatchStore(dataDir);
    this.jdWeb = jdWeb;
    this.jdPortal = jdPortal;
    this._printer = printer;
    this._actions = actions;
    this._sfRenewInflight = null;
    this._jdSessionInflight = null;
  }

  /**
   * Ensures sf.website cookies are active; if expired and sf.app is active,
   * silently renews them under a single-flight mutex.
   */
  async ensureSfWebsiteSession(now = Date.now()) {
    const channels = await this.sessions.assessChannels(now);
    if (channels['sf.website']?.active) return {state: 'active', channel: 'sf.website'};
    if (!channels['sf.app']?.active) return {state: 'login_required', channel: 'sf.website'};
    if (!this._sfRenewInflight) {
      this._sfRenewInflight = renewSfWebsite({engine: this}).finally(() => {
        this._sfRenewInflight = null;
      });
    }
    return this._sfRenewInflight;
  }

  /**
   * Ensures jd.app is fresh and jd.business cookies are populated under a
   * single-flight mutex.
   */
  async ensureJdBusinessSession(now = Date.now()) {
    if (!this._jdSessionInflight) {
      this._jdSessionInflight = ensureJdBusinessAuth({engine: this, now}).finally(() => {
        this._jdSessionInflight = null;
      });
    }
    return this._jdSessionInflight;
  }

  labelPrinter() {
    if (!this._printer) this._printer = createHalfPagePrinter({dataDir: this.dataDir, engine: this});
    return this._printer;
  }

  /** Local only: carrier logins never run through a remote connection. */
  actionManager() {
    if (!this._actions) {
      this._actions = createActionManager({
        engine: this,
        onJdAppReady: () => this.checkJdMonthlyEligibility(),
      });
    }
    return this._actions;
  }

  jdWebChannel() {
    if (!this.jdWeb) {
      this.jdWeb = new JdWebChannel({
        dataDir: this.dataDir,
        engine: this,
        resolveDistrict: async address => (await this.resolveHkDistrict(address))?.result || null,
      });
    }
    return this.jdWeb;
  }

  jdPortalChannel() {
    if (!this.jdPortal) this.jdPortal = new JdPortal({dataDir: this.dataDir, engine: this});
    return this.jdPortal;
  }

  async getConfig() {
    if (this._configOverride) return this._configOverride;
    return loadConfig(this.dataDir);
  }

  async workerClient() {
    const config = await this.getConfig();
    return new WorkerClient({
      config,
      getSessionCanaries: () => this.sessions.collectSessionCanaries(),
      fetchImpl: this.workerFetchImpl,
    });
  }

  async recoverInterruptedJobs() {
    const recovered = await withLocalLock(this.dataDir, 'state', () => recoverInterruptedJobs(this.dataDir));
    await this.batch.recoverInterrupted(this.safety).catch(() => {});
    return recovered;
  }

  /**
   * Executes a stateless Worker step machine:
   * - Worker returns `http_request` -> Local Client injects credentials & calls carrier/ALS from user's HK IP
   * - Worker returns `packet_seal`  -> Local Client seals local secret TLV + TEA locally & calls carrier directly
   * - Worker returns `done`         -> Returns normalized result
   *
   * Any thrown error carries `carrierContacted`: true once an http_request or
   * packet_seal step has started, i.e. the carrier may have acted on it.
   */
  async runStepMachine(initialEndpoint, initialBody, options = {}) {
    const progress = {carrierContacted: false};
    try {
      return await this._runSteps(initialEndpoint, initialBody, options, progress);
    } catch (err) {
      if (err && typeof err === 'object') err.carrierContacted = progress.carrierContacted;
      throw err;
    }
  }

  async _runSteps(initialEndpoint, initialBody, {localSecrets = null} = {}, progress) {
    const worker = await this.workerClient();
    let endpoint = initialEndpoint;
    let body = initialBody;

    for (let step = 0; step < MAX_STEP_LOOP; step++) {
      const {data, notice, plan} = await worker.post(endpoint, body);

      if (data.action === 'done') {
        return {
          result: data.result,
          commitToken: data.commitToken || null,
          commitExpiresAt: data.commitExpiresAt || null,
          nextEndpoint: data.nextEndpoint || null,
          notice,
          plan,
        };
      }

      if (data.action === 'http_request') {
        const reqChannel = data.request?.authChannel;
        if (reqChannel === 'sf.website') {
          await this.ensureSfWebsiteSession().catch(() => null);
        } else if (reqChannel === 'jd.business') {
          const jdApp = await this.sessions.getSession('jd.app');
          if (jdApp?.a2 && jdApp?.pin) {
            await this.ensureJdBusinessSession().catch(() => null);
          }
        } else if (reqChannel === 'jd.gateway') {
          const jdApp = await this.sessions.getSession('jd.app');
          if (jdApp?.a2 && jdApp?.pin && Number.isFinite(jdApp.refreshAt) && Date.now() >= jdApp.refreshAt) {
            await refreshJdApp({engine: this}).catch(() => null);
          }
        }
        progress.carrierContacted = true;
        const carrierResp = await executeLocalHttpRequest(data.request, {
          sessionStore: this.sessions,
          fetchImpl: this.fetchImpl,
        });
        // Final step whose response (e.g. label page images) stays on this machine.
        if (data.request?.localOnly === true) {
          return {
            result: {localOnly: true, requestId: data.request.id || null, status: carrierResp.httpStatus, body: carrierResp.bodyJson ?? carrierResp.bodyText},
            notice,
            plan,
          };
        }
        endpoint = data.nextEndpoint || initialEndpoint;
        body = {
          stepToken: data.stepToken,
          response: {
            id: data.request?.id || null,
            status: carrierResp.httpStatus,
            body: carrierResp.bodyJson !== null ? carrierResp.bodyJson : carrierResp.bodyText,
          },
        };
        continue;
      }

      if (data.action === 'packet_seal') {
        const sealed = sealLocalPacket(data.seal, localSecrets || {});
        progress.carrierContacted = true;
        const resp = await this.fetchImpl(data.seal.targetUrl, {
          method: 'POST',
          headers: data.seal.headers || {'Content-Type': 'application/x-www-form-urlencoded'},
          body: sealed.body,
        });
        const rawText = await resp.text();
        const decrypted = sealed.decodeResponse(rawText);
        const {localSecrets: extracted, nonSecret} = extractResponseTlvs(decrypted, data.expect || null);

        // Persist extracted carrier secrets strictly locally (never sent to Worker).
        if (extracted.a2) {
          const now = Date.now();
          const prior = (await this.sessions.getSession('jd.app')) || {};
          await this.sessions.saveSession('jd.app', {
            ...prior,
            a2: extracted.a2,
            pin: extracted.pin || prior.pin || '',
            refreshAt: nonSecret.refreshSec ? now + nonSecret.refreshSec * 1000 : prior.refreshAt ?? null,
            expiresAt: nonSecret.expireSec ? now + nonSecret.expireSec * 1000 : prior.expiresAt ?? null,
          });
        }
        if (extracted.jumpUrl) {
          // Follow business jump redirect chain strictly locally to collect M-ticket cookies.
          await this._followLocalBusinessJump(extracted.jumpUrl);
        }

        if (!data.nextEndpoint) {
          return {result: nonSecret, notice, plan};
        }
        endpoint = data.nextEndpoint;
        body = {
          stepToken: data.stepToken,
          nonSecret,
        };
        continue;
      }

      const err = new Error(`unknown_worker_action:${data.action}`);
      err.code = 'unknown_worker_action';
      throw err;
    }

    const err = new Error('step_machine_limit_exceeded');
    err.code = 'step_machine_limit_exceeded';
    throw err;
  }

  async _followLocalBusinessJump(jumpUrl, maxHops = 10) {
    let url = jumpUrl;
    let jar = await this.sessions.getCookieJar('jd.business');
    const {applySetCookies, formatCookieHeader} = await import('./http-exec.mjs');
    for (let hop = 0; hop < maxHops; hop++) {
      const headers = {};
      const cookie = formatCookieHeader(jar, url);
      if (cookie) headers.Cookie = cookie;
      const res = await this.fetchImpl(url, {method: 'GET', headers, redirect: 'manual'});
      const setCookies = typeof res.headers?.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      if (setCookies.length) {
        jar = applySetCookies(jar, setCookies, url);
      }
      const loc = res.headers?.get?.('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        url = new URL(loc, url).toString();
        continue;
      }
      break;
    }
    await this.sessions.saveCookieJar('jd.business', jar);
  }

  async _batchSummary() {
    try {
      const queue = await this.batch.load();
      const items = Array.isArray(queue?.items) ? queue.items : [];
      return {
        revision: Number(queue?.revision || 0),
        total: items.length,
        queued: items.filter(item => item.state === 'queued').length,
        uncertain: items.filter(item => item.state === 'book_uncertain').length,
      };
    } catch {
      return {revision: 0, total: 0, queued: 0, uncertain: 0};
    }
  }

  async getStatus() {
    const config = await this.getConfig();
    const [sessions, channels, batch] = await Promise.all([
      this.sessions.assessStatus(),
      this.sessions.assessChannels(),
      this._batchSummary(),
    ]);
    let workerHealth = {reachable: false};
    try {
      const wc = await this.workerClient();
      const {data} = await wc.health();
      workerHealth = {reachable: true, ...data};
    } catch (err) {
      workerHealth = {reachable: false, error: err.message};
    }
    const update = evaluateUpdateState({
      minClientVersion: workerHealth.min_client_version || null,
      latestClientVersion: workerHealth.latest_client_version || null,
    });
    return {
      approvalMode: config.approvalMode,
      autoLimits: config.autoLimits,
      hasApiKey: Boolean(config.apiKey),
      worker: workerHealth,
      update,
      sessions,
      channels,
      batch,
      activeActions: this._actions ? this._actions.listActive() : [],
    };
  }

  // --- setup, config & auth lifecycle (local MCP only) ---

  async doctor(options = {}) {
    const {runDoctor} = await import('../setup/doctor.mjs');
    const [config, authStatus, batch] = await Promise.all([
      this.getConfig(),
      this.authStatus(),
      this._batchSummary(),
    ]);
    const activeActions = this._actions ? this._actions.listActive() : [];
    return runDoctor({
      engine: this,
      dataDir: this.dataDir,
      config,
      authStatus,
      batch,
      activeActions,
      ...options,
    });
  }

  async setupEnsureDeps(options = {}) {
    return setupEnsureDeps({detectPrinter: detectDefaultPrinter, ...options});
  }

  async configSet(patch) {
    const next = applyConfigSet(await this.getConfig(), patch);
    if (this._configOverride) this._configOverride = next;
    else await saveConfig(next, this.dataDir);
    return {state: 'config_saved', config: maskedConfigView(next)};
  }

  async maskedConfig() {
    return maskedConfigView(await this.getConfig());
  }

  async authStatus({channel = null, carrier = null, courier = null} = {}) {
    if (channel != null && !AUTH_CHANNELS.includes(channel)) throw codeError('validation_error', {reason: 'channel'});
    const targetCarrier = carrier ?? courier ?? null;
    if (targetCarrier != null && targetCarrier !== 'sf' && targetCarrier !== 'jd') {
      throw codeError('validation_error', {reason: 'carrier'});
    }
    const all = await this.sessions.assessChannels();
    let channels;
    if (channel) {
      channels = {[channel]: all[channel]};
    } else if (targetCarrier === 'sf') {
      channels = {'sf.app': all['sf.app'], 'sf.website': all['sf.website']};
    } else if (targetCarrier === 'jd') {
      channels = {'jd.app': all['jd.app'], 'jd.web_send': all['jd.web_send'], 'jd.portal': all['jd.portal']};
    } else {
      channels = all;
    }
    return {channels, actions: this._actions ? this._actions.listActive() : []};
  }

  async checkJdMonthlyEligibility({monthlyAccount = null} = {}) {
    const config = await this.getConfig();
    const account = monthlyAccount || config.jd?.monthlyAccount || null;
    const {result} = await this.runStepMachine('/v1/jd/app/monthly-check', account ? {monthlyAccount: account} : {});
    return {
      ...result,
      channel: 'jd.monthly_check',
    };
  }

  async _renewOne(channel, {skipIfActive}) {
    if (channel === 'jd.monthly_check') {
      return this.checkJdMonthlyEligibility();
    }
    if (channel === 'sf.website') {
      if (skipIfActive && (await this.sessions.assessChannels())['sf.website'].active) return {state: 'session_valid', channel};
      return renewSfWebsite({engine: this});
    }
    if (channel === 'jd.portal' || channel === 'jd.web_send') {
      const checked = channel === 'jd.portal' ? await this.jdPortalChannel().checkSession() : await this.jdWebChannel().checkSession();
      if (checked?.state === 'signed_in' || checked?.state === 'signed_out') await this.sessions.markBrowserChannel(channel, checked.state);
      const state = checked?.state === 'signed_in' ? 'session_valid' : checked?.state === 'signed_out' ? 'login_required' : 'session_unverified';
      return {state, channel, ...(state === 'login_required' ? {next: {tool: 'couriermcp_auth_login', args: {channel}}} : {})};
    }
    if (channel === 'jd.app') {
      const refreshed = await refreshJdApp({engine: this, force: !skipIfActive});
      if (refreshed.state === 'login_required') {
        return {state: 'login_required', channel: 'jd.app', code: 'jd_app_login_required', next: {tool: 'couriermcp_auth_login', args: {channel: 'jd.app'}}};
      }
      if (refreshed.state === 'renewed') {
        await jumpJdBusiness({engine: this}).catch(() => null);
      }
      return refreshed;
    }
    const view = (await this.sessions.assessChannels())[channel];
    if (view.active) return {state: 'session_valid', channel, session_expires_at: view.session_expires_at};
    return {state: 'login_required', channel, code: channel === 'sf.app' ? 'sf_app_login_required' : 'jd_app_login_required', next: {tool: 'couriermcp_auth_login', args: {channel}}};
  }

  /** Silent renew / headless verification. sf.website needs a live sf.app session (sf_app_login_required). */
  async authRenew({channel = 'all'} = {}) {
    if (channel !== 'all' && channel !== 'jd.monthly_check' && !AUTH_CHANNELS.includes(channel)) {
      throw codeError('validation_error', {reason: 'channel'});
    }
    if (channel !== 'all') return this._renewOne(channel, {skipIfActive: false});
    const results = [];
    for (const each of AUTH_CHANNELS) {
      try {
        results.push(await this._renewOne(each, {skipIfActive: true}));
      } catch (err) {
        results.push({state: 'failed', channel: each, code: err?.code || 'renew_failed'});
      }
    }
    return {state: 'renew_done', results};
  }

  authLogin(args = {}) {
    return this.actionManager().startLogin(args);
  }

  actionPoll(args = {}) {
    return this.actionManager().poll(args);
  }

  actionCancel(args = {}) {
    return this.actionManager().cancel(args);
  }

  // --- shipments & labels ---

  async _readLocalJobs({carrier = null, state = null, limit = 50} = {}) {
    const max = Number.isInteger(limit) ? Math.min(50, Math.max(1, limit)) : 50;
    let names = [];
    try {
      names = await readdir(this.safety.paths.jobsDir);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const journal = (await new PrintJournal(this.dataDir).load()).printed;
    const rows = [];
    for (const name of names.filter(file => file.endsWith('.json'))) {
      let job;
      try {
        job = JSON.parse(await readFile(join(this.safety.paths.jobsDir, name), 'utf8'));
      } catch {
        continue;
      }
      if (carrier && job.carrier !== carrier) continue;
      if (state && job.state !== state) continue;
      rows.push({
        jobKey: job.jobKey || name.replace(/\.json$/, ''),
        carrier: job.carrier,
        reference: job.reference || null,
        state: job.state,
        channel: job.channel || null,
        waybillNo: job.waybillNo || null,
        appointmentNo: job.appointmentNo || null,
        print: job.waybillNo && journal[job.waybillNo] ? journal[job.waybillNo].state || 'printed' : null,
        updatedAt: job.updatedAt || null,
      });
    }
    rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return {rows: rows.slice(0, max), total: rows.length};
  }

  async listShipments({carrier = null, courier = null, channel = 'auto', state = null, page = 1, limit = 50} = {}) {
    const targetCarrier = carrier ?? courier ?? null;
    const {rows: localRows, total: localTotal} = await this._readLocalJobs({carrier: targetCarrier, state, limit});
    if (channel === 'local' || !targetCarrier || state != null) {
      return {shipments: localRows, jobs: localRows, localJobs: localRows, total: localTotal, channel: 'local'};
    }

    if (targetCarrier === 'sf') {
      try {
        const {result} = await this.trackShipment({carrier: 'sf', lookupKind: 'list', page});
        const waybills = result?.waybills || result?.list || result?.orders || result?.rows || [];
        return {
          carrier: 'sf',
          channel: 'web',
          page,
          state: result?.state || 'listed',
          waybills,
          result,
          shipments: localRows,
          jobs: localRows,
          localJobs: localRows,
          total: result?.total ?? localTotal,
        };
      } catch (err) {
        if (channel !== 'auto') throw err;
        return {
          carrier: 'sf',
          channel: 'local',
          page,
          waybills: [],
          shipments: localRows,
          jobs: localRows,
          localJobs: localRows,
          total: localTotal,
          liveError: err?.code || err?.message || 'list_unavailable',
        };
      }
    }

    if (targetCarrier === 'jd') {
      if (channel === 'web') {
        const webRes = await this.jdWebChannel().list(page);
        return {
          carrier: 'jd',
          channel: 'web',
          page,
          state: webRes?.state || 'ok',
          total: webRes?.total ?? localTotal,
          deliveries: webRes?.rows || webRes?.deliveries || [],
          rows: webRes?.rows || [],
          result: webRes,
          shipments: localRows,
          jobs: localRows,
          localJobs: localRows,
        };
      }

      let appErr = null;
      try {
        const {result} = await this.runStepMachine('/v1/jd/app/list', {page});
        if (result?.state !== 'list_unavailable' || channel === 'app') {
          return {
            carrier: 'jd',
            channel: 'app',
            page,
            state: result?.state || 'sent',
            total: result?.total ?? localTotal,
            deliveries: result?.deliveries || [],
            result,
            shipments: localRows,
            jobs: localRows,
            localJobs: localRows,
          };
        }
        appErr = codeError('list_unavailable');
      } catch (err) {
        if (channel === 'app') throw err;
        appErr = err;
      }

      // channel === 'auto' fallback to jd.web_send
      try {
        const webRes = await this.jdWebChannel().list(page);
        return {
          carrier: 'jd',
          channel: 'web',
          page,
          state: webRes?.state || 'ok',
          total: webRes?.total ?? localTotal,
          deliveries: webRes?.rows || webRes?.deliveries || [],
          rows: webRes?.rows || [],
          result: webRes,
          shipments: localRows,
          jobs: localRows,
          localJobs: localRows,
        };
      } catch (webErr) {
        return {
          carrier: 'jd',
          channel: 'local',
          page,
          deliveries: [],
          shipments: localRows,
          jobs: localRows,
          localJobs: localRows,
          total: localTotal,
          liveError: webErr?.code || appErr?.code || 'list_unavailable',
        };
      }
    }

    throw codeError('validation_error', {reason: 'carrier'});
  }

  async labelPreview({
    carrier,
    waybillNo,
    appointmentNo = null,
    items = [],
    packingListText = null,
    recipient = null,
    reference = null,
    remark = null,
    shopName = null,
    sender = null,
    stickerCode = null,
    checkboxItems = false,
    freshLabel,
    includeThumbnail = true,
  } = {}, {printer = null} = {}) {
    const job = waybillNo ? await this.safety.findJobByWaybill(waybillNo) : null;
    return (printer || this.labelPrinter()).labelPreview({
      carrier,
      waybillNo,
      appointmentNo: appointmentNo || job?.appointmentNo || null,
      items: Array.isArray(items) ? items : [],
      ...(packingListText != null ? {packingListText} : {}),
      recipient,
      reference: reference || job?.reference || null,
      remark,
      ...(shopName != null ? {shopName} : {}),
      ...(sender != null ? {sender} : {}),
      ...(stickerCode != null ? {stickerCode} : {}),
      ...(checkboxItems ? {checkboxItems: true} : {}),
      freshLabel: freshLabel ?? carrier !== 'jd',
      includeThumbnail,
    });
  }

  async labelPrint({printPreviewId, printer = null, acknowledgeTruncatedLines = null, allowReprint = false} = {}, {printer: printerImpl = null} = {}) {
    return (printerImpl || this.labelPrinter()).labelPrint({
      printPreviewId,
      ...(printer ? {printer} : {}),
      acknowledgeTruncatedLines,
      allowReprint,
    });
  }

  // --- batch queue ---

  async batchAdd(input = {}, {scope = LOCAL_SCOPE, source = 'mcp'} = {}) {
    const carrier = String(input?.carrier || '').toLowerCase();
    if (input.reference) {
      const queue = await this.batch.load();
      if (queue.items.some(item => item.carrier === carrier && item.reference === input.reference && item.state !== 'failed_before_send')) {
        throw codeError('duplicate_batch_reference', {reference: input.reference});
      }
    }
    const packing = (Array.isArray(input.packingItems) ? input.packingItems : Array.isArray(input.items) ? input.items : []).slice(0, 40);
    const packingListText = typeof input.packingListText === 'string' ? input.packingListText : null;
    const shipment = {...input};
    delete shipment.packingItems;
    delete shipment.packingListText;
    const draft = await this.draftShipment(shipment, {source: source === 'remote_mcp' ? 'remote_mcp_batch' : 'batch'});
    const recipient = shipment.recipient || {};
    const packingSha256 = packingListText != null
      ? sha256Hex(canonical({packing, packingListText}))
      : sha256Hex(canonical(packing));
    const item = {
      itemId: `itm_${randomBytes(8).toString('hex')}`,
      scope,
      source,
      carrier: draft.carrier,
      channel: draft.channel || null,
      draftId: draft.draftId,
      shipment,
      shipmentSha256: sha256Hex(canonical(shipment)),
      quoteHkd: quoteAmountHkd(draft.quote),
      packing,
      packingListText,
      packingSha256,
      reference: shipment.reference || draft.reference || null,
      pickupPoint: draft.summary?.pickupPoint || null,
      recipient: {name: recipient.name || null, district: draft.summary?.pickupPoint?.hkDistrict18 || recipient.district || null},
      state: 'queued',
      addedAt: new Date().toISOString(),
    };
    const {queuedCount, revision} = await this.batch.add(item);
    return {
      state: 'batch_item_added',
      itemId: item.itemId,
      carrier: item.carrier,
      channel: item.channel,
      quoteHkd: item.quoteHkd,
      queuedCount,
      queueRevision: revision,
      next: {tool: 'couriermcp_batch_review', args: {}},
    };
  }

  batchRemove(args = {}, {scope = LOCAL_SCOPE} = {}) {
    return this.batch.remove(args, {scope}).then(out => ({state: 'batch_updated', ...out}));
  }

  batchItemView(item, {redact = false} = {}) {
    const pt = item.pickupPoint || null;
    return {
      itemId: item.itemId,
      carrier: item.carrier,
      channel: item.channel,
      reference: item.reference,
      state: item.state,
      quoteHkd: item.quoteHkd ?? null,
      waybillNo: item.waybillNo || null,
      error: item.error || null,
      recipient: {
        name: redact ? maskName(item.recipient?.name) : item.recipient?.name || null,
        district: item.recipient?.district || null,
        ...(pt ? {deliveryMode: 'self_pickup'} : {}),
        ...(!redact && pt ? {pickupPointCode: pt.serviceCode, pickupPointName: pt.name} : {}),
      },
    };
  }

  async batchQueueView({scope = LOCAL_SCOPE, redact = false} = {}) {
    const queue = await this.batch.load();
    const items = visibleItems(queue.items, scope);
    return {revision: queue.revision, queuedCount: items.filter(item => item.state === 'queued').length, items: items.map(item => this.batchItemView(item, {redact}))};
  }

  async batchReview({printMode = 'none'} = {}, {scope = LOCAL_SCOPE, allowPaper = true, redact = false} = {}) {
    if (!PRINT_MODES.includes(printMode)) throw codeError('print_mode_invalid', {allowed: PRINT_MODES});
    if (!allowPaper && printMode === 'paper') throw codeError('print_mode_not_remote');
    const queue = await this.batch.load();
    const visible = visibleItems(queue.items, scope);
    const queued = visible.filter(item => item.state === 'queued');
    const items = visible.map(item => this.batchItemView(item, {redact}));
    if (!queued.length) {
      return {
        state: 'batch_empty',
        batchReviewId: null,
        printMode,
        itemCount: 0,
        quotedCount: 0,
        unquotedCount: 0,
        knownSubtotalHkd: 0,
        totalHkd: 0,
        quoteComplete: true,
        items,
      };
    }
    const quotedCount = queued.filter(item => item.quoteHkd != null).length;
    const unquotedCount = queued.length - quotedCount;
    const knownSubtotalHkd = Number(queued.reduce((sum, item) => sum + (item.quoteHkd ?? 0), 0).toFixed(2));
    const quoteComplete = unquotedCount === 0;
    const totalHkd = quoteComplete ? knownSubtotalHkd : null;
    const hash = queueHash(queued);
    const {batchReviewId, payload} = await this.batch.issueReview({
      scope, queueHash: hash, printMode, itemCount: queued.length, totalHkd, knownSubtotalHkd, unquotedCount,
    });
    return {
      state: 'batch_review_ready',
      batchReviewId,
      expiresAt: new Date(payload.expiresAt).toISOString(),
      printMode,
      itemCount: queued.length,
      quotedCount,
      unquotedCount,
      knownSubtotalHkd,
      totalHkd,
      quoteComplete,
      queueHash: hash,
      items,
      next: {
        tool: 'couriermcp_batch_commit',
        args: {batchReviewId},
        hint: quoteComplete
          ? 'Confirm every item and the total with the owner first.'
          : `${unquotedCount} item(s) have no live quote (known subtotal HK$${knownSubtotalHkd}). Confirm every item with the owner before committing.`,
      },
    };
  }

  /**
   * Books exactly the frozen items. Remote commits reserve the whole batch
   * against remoteLimits in one step before item #1 and give back the quota of
   * items that provably never reached the carrier. Each item is isolated: an
   * uncertain one is locked and the rest continue (unless failFast is true).
   */
  async batchCommit({batchReviewId, approvalToken: _approvalToken = null, failFast = false, autoPrint: _autoPrint = null} = {}, {scope = LOCAL_SCOPE, remoteLimits = null, printer = null} = {}) {
    const batchLock = await acquireRefreshedLock(this.dataDir, 'batch', {owner: {scope}});
    try {
      return await this._batchCommitLocked({batchReviewId, failFast}, {scope, remoteLimits, printer});
    } finally {
      await batchLock.release();
    }
  }

  async _batchCommitLocked({batchReviewId, failFast = false}, {scope = LOCAL_SCOPE, remoteLimits = null, printer = null}) {
    const payload = await this.batch.verifyReview(batchReviewId);
    if (payload.scope !== scope) throw codeError('batch_review_invalid');
    const prior = await this.batch.ledgerEntry(payload.nonce);
    if (prior?.state === 'committed' && prior.result) return {...prior.result, replayed: true};
    if (prior) throw codeError('batch_review_used', {outcomeUnknown: true});
    if (Date.now() >= payload.expiresAt) throw codeError('batch_review_expired');
    if (scope !== LOCAL_SCOPE && payload.printMode === 'paper') throw codeError('print_mode_not_remote');
    const queued = visibleItems((await this.batch.load()).items, scope).filter(item => item.state === 'queued');
    if (queued.length !== payload.itemCount || queueHash(queued) !== payload.queueHash) throw codeError('batch_review_stale');

    const reservedHkd = payload.totalHkd ?? payload.knownSubtotalHkd ?? 0;
    let reserved = false;
    if (remoteLimits) {
      if (queued.some(item => item.quoteHkd == null)) throw codeError('quote_missing');
      try {
        await this.safety.checkAndRecordAutoCommit({estimatedHkd: reservedHkd, parcels: payload.itemCount, autoLimits: remoteLimits, counter: 'remote_mcp'});
      } catch (err) {
        if (err.code === 'auto_limit_exceeded') throw codeError('remote_limit_exceeded', {limits: remoteLimits, retryable: false});
        throw err;
      }
      reserved = true;
    }
    try {
      await this.batch.consumeReview(payload);
    } catch (err) {
      if (reserved) await this.safety.releaseAutoCommit({parcels: payload.itemCount, estimatedHkd: reservedHkd, counter: 'remote_mcp'});
      throw err;
    }

    // Single pre-batch JD web-dry-fill preflight for page-wide stops.
    let jdWebPageStop = null;
    const firstJdWeb = queued.find(item => item.carrier === 'jd' && item.channel === WEB_CHANNEL);
    if (firstJdWeb) {
      try {
        const dry = await this.jdWebChannel().preview(firstJdWeb.shipment);
        if (dry?.state && dry.state !== 'dry_fill' && WEB_PAGE_STOPS.has(dry.state)) {
          jdWebPageStop = dry.state;
        }
      } catch (err) {
        const stopCode = err?.code || err?.message;
        if (WEB_PAGE_STOPS.has(stopCode)) jdWebPageStop = stopCode;
      }
    }

    const rows = [];
    let stopped = false;
    for (const item of queued) {
      if (stopped) {
        rows.push({
          itemId: item.itemId,
          carrier: item.carrier,
          reference: item.reference,
          quoteHkd: item.quoteHkd ?? null,
          state: 'skipped_fail_fast',
          processed: false,
        });
        continue;
      }
      if (jdWebPageStop && item.carrier === 'jd' && item.channel === WEB_CHANNEL) {
        await this.batch.patchItem(item.itemId, {state: 'failed_before_send', error: jdWebPageStop});
        const row = {
          itemId: item.itemId,
          carrier: item.carrier,
          reference: item.reference,
          quoteHkd: item.quoteHkd ?? null,
          state: 'failed_before_send',
          reason: jdWebPageStop,
          outcomeUnknown: false,
        };
        rows.push(row);
        if (failFast) stopped = true;
        continue;
      }
      const row = await this._commitBatchItem(item);
      rows.push(row);
      if (failFast && row.state !== 'booked') stopped = true;
    }

    if (reserved) {
      const unused = rows.filter(row => !BOOKED_ITEM_STATES.has(row.state));
      if (unused.length) {
        const hkd = Number(unused.reduce((sum, row) => sum + (row.quoteHkd || 0), 0).toFixed(2));
        await this.safety.releaseAutoCommit({parcels: unused.length, estimatedHkd: hkd, counter: 'remote_mcp'});
      }
    }
    if (payload.printMode !== 'none') await this._batchPrint(rows, queued, payload.printMode, printer || this.labelPrinter());

    const printSpooledCount = payload.printMode === 'paper'
      ? rows.filter(row => row.print?.state === 'printed').length
      : 0;
    const printFailedCount = payload.printMode === 'paper'
      ? rows.filter(row => row.state === 'booked' && row.print?.state !== 'printed').length
      : 0;
    const printPreviewedCount = rows.filter(row => row.print?.state === 'previewed').length;
    const printUncertainCount = rows.filter(row => row.print?.state === 'print_uncertain').length;
    let printState = 'none';
    if (payload.printMode === 'paper') {
      if (printUncertainCount > 0) printState = 'uncertain';
      else if (printSpooledCount > 0) printState = 'spooled';
      else if (printFailedCount > 0) printState = 'failed_before_spool';
    } else if (payload.printMode === 'preview') {
      printState = printPreviewedCount > 0 ? 'preview_generated' : 'none';
    }

    const result = {
      state: 'batch_done',
      printMode: payload.printMode,
      itemCount: rows.length,
      bookedCount: rows.filter(row => row.state === 'booked').length,
      uncertainCount: rows.filter(row => row.state === 'book_uncertain').length,
      failedCount: rows.filter(row => !BOOKED_ITEM_STATES.has(row.state)).length,
      printSpooledCount,
      printFailedCount,
      printing: {
        mode: payload.printMode,
        state: printState,
        spooledCount: printSpooledCount,
        failedCount: printFailedCount,
        previewedCount: printPreviewedCount,
        uncertainCount: printUncertainCount,
      },
      rows,
    };
    await this.batch.finishReview(payload, result);
    return result;
  }

  async _commitBatchItem(item) {
    const base = {itemId: item.itemId, carrier: item.carrier, reference: item.reference, quoteHkd: item.quoteHkd ?? null};
    if (!(await this.batch.claim(item.itemId))) return {...base, state: 'removed_before_send'};
    const failSafe = async reason => {
      await this.batch.patchItem(item.itemId, {state: 'failed_before_send', error: reason});
      return {...base, state: 'failed_before_send', reason, outcomeUnknown: false};
    };
    let draftId = item.draftId;
    const preview = await this.safety.getPreview(draftId);
    if (!preview || !isPendingPreview(preview) || Date.now() > preview.expiresAt) {
      // The reviewed quote is binding: a fresh draft may only cost the same or less.
      let fresh;
      try {
        fresh = await this.draftShipment(item.shipment, {source: 'batch'});
      } catch (err) {
        return failSafe(err?.code || 'redraft_failed');
      }
      const quote = quoteAmountHkd(fresh.quote);
      if ((item.quoteHkd == null) !== (quote == null) || (quote != null && quote > item.quoteHkd)) return failSafe('quote_changed');
      draftId = fresh.draftId;
    }
    await this.batch.patchItem(item.itemId, {state: 'submitting', draftId});
    try {
      const {result} = await this.commitShipment({draftId});
      if (result?.state === 'book_rejected') {
        const reason = result?.reason || result?.message || 'book_rejected';
        await this.batch.patchItem(item.itemId, {state: 'book_rejected', error: reason});
        return {...base, state: 'book_rejected', reason, outcomeUnknown: false};
      }
      const state = result?.state === 'book_uncertain' ? 'book_uncertain' : 'booked';
      const waybillNo = result?.waybillNo || null;
      const appointmentNo = result?.appointmentNo || null;
      await this.batch.patchItem(item.itemId, {state, waybillNo, appointmentNo});
      return {...base, state, waybillNo, appointmentNo, ...(state === 'book_uncertain' ? {outcomeUnknown: true} : {})};
    } catch (err) {
      if (err?.carrierContacted !== true) return failSafe(err?.code || 'commit_failed');
      await this.batch.patchItem(item.itemId, {state: 'book_uncertain', error: err?.code || 'commit_failed'});
      return {...base, state: 'book_uncertain', reason: err?.code || 'commit_failed', outcomeUnknown: true};
    }
  }

  /** JD labels for the whole batch come from one portal session, then each sheet is previewed (and printed for paper). */
  async _batchPrint(rows, items, printMode, printer) {
    const byId = new Map(items.map(item => [item.itemId, item]));
    const booked = rows.filter(row => row.state === 'booked' && row.waybillNo);
    const jdWaybills = booked.filter(row => row.carrier === 'jd').map(row => row.waybillNo);
    const jdLabel = new Map();
    for (let at = 0; at < jdWaybills.length; at += JD_LABEL_SESSION_MAX) {
      const chunk = jdWaybills.slice(at, at + JD_LABEL_SESSION_MAX);
      try {
        const out = await this.jdPortalChannel().fetchLabels({waybillNos: chunk, freshLabel: false});
        for (const label of out.labels || []) jdLabel.set(label.waybillNo, label.state);
        for (const code of chunk) if (!jdLabel.has(code)) jdLabel.set(code, out.state || 'label_unavailable');
      } catch (err) {
        for (const code of chunk) jdLabel.set(code, err?.code || 'label_unavailable');
      }
    }
    for (const row of booked) {
      if (row.carrier === 'jd' && jdLabel.get(row.waybillNo) !== 'label_ready') {
        row.print = {state: 'not_printed', reason: jdLabel.get(row.waybillNo) || 'label_unavailable'};
        continue;
      }
      const item = byId.get(row.itemId);
      try {
        const preview = await printer.labelPreview({
          carrier: row.carrier,
          waybillNo: row.waybillNo,
          appointmentNo: row.appointmentNo,
          items: item?.packing || [],
          ...(item?.packingListText != null ? {packingListText: item.packingListText} : {}),
          recipient: item?.shipment?.recipient
            ? {...item.shipment.recipient, ...(item.pickupPoint ? {pickupPoint: item.pickupPoint} : {})}
            : null,
          reference: row.reference,
          remark: item?.shipment?.remark || null,
          freshLabel: row.carrier !== 'jd',
          includeThumbnail: false,
        });
        Object.assign(row, {printPreviewId: preview.printPreviewId, textFit: preview.textFit, textLinesOmitted: preview.textLinesOmitted || 0});
        if (printMode !== 'paper') {
          row.print = {state: 'previewed'};
        } else if (preview.textFit === 'truncated') {
          row.print = {state: 'not_printed', reason: 'truncated_ack_required', textLinesOmitted: preview.textLinesOmitted};
        } else {
          const printed = await printer.labelPrint({printPreviewId: preview.printPreviewId});
          row.print = {state: 'printed', printerJobId: printed?.printerJobId ?? null};
        }
      } catch (err) {
        row.print = err?.code === 'print_uncertain' || err?.code === 'print_job_required'
          ? {state: 'print_uncertain', error: err.code}
          : {state: 'not_printed', reason: err?.code || 'print_failed'};
      }
      await this.batch.patchItem(row.itemId, {print: row.print});
    }
  }

  async draftShipment(input, {source = 'api'} = {}) {
    return withLocalLock(this.dataDir, 'state', async () => {
      const carrier = String(input?.carrier || '').toLowerCase();
      if (carrier !== 'sf' && carrier !== 'jd') {
        const err = new Error('unsupported_carrier');
        err.code = 'validation_error';
        throw err;
      }
      if (carrier === 'jd') {
        const guard = looksLikeSfPickupForJd(input.recipient);
        if (guard.blocked) {
          throw codeError('jd_sf_pickup_point_unsupported', {
            carrier: 'jd',
            notSent: true,
            ...(guard.code ? {pickupPointCode: guard.code} : {}),
          });
        }
      }
      const rawRecipient = normalizePartyPhone(input.recipient);
      const rawPointCode = rawRecipient && typeof rawRecipient === 'object'
        ? String(rawRecipient.pickupPointCode || rawRecipient.serviceCode || rawRecipient.pointCode || '').trim()
        : '';
      const normalizedPointCode = rawPointCode ? (normalizeSfPointCode(rawPointCode) || rawPointCode.toUpperCase()) : '';
      const cleanRecipient = rawRecipient && typeof rawRecipient === 'object'
        ? {...rawRecipient, ...(normalizedPointCode ? {pickupPointCode: normalizedPointCode} : {})}
        : rawRecipient;
      const hasDest = Boolean(String(cleanRecipient?.address || '').trim() || String(cleanRecipient?.pickupPointCode || '').trim());
      if (!hasDest) {
        throw codeError('validation_error', {missing: ['recipient.address']});
      }
      const rawRef = input.reference && String(input.reference).trim() ? String(input.reference).trim() : null;
      const effectiveReference = rawRef || (carrier === 'sf' ? mintSfAutoReference() : null);
      if (effectiveReference) {
        await this.safety.assertNotDuplicateOrUncertain(carrier, effectiveReference);
      }
      const config = await this.getConfig();
      const endpoint = carrier === 'sf' ? '/v1/sf/door/prepare' : '/v1/jd/app/prepare';
      const senderInput = normalizePartyPhone(input.sender || {});
      const senderPatch = {};
      for (const [k, v] of Object.entries(senderInput || {})) {
        if (v !== undefined && v !== null && String(v).trim() !== '') senderPatch[k] = v;
      }
      const defaultPay = carrier === 'sf' ? (config.sf?.defaultPayWay || 'sender') : (config.jd?.defaultPayMethod || 'sender');
      const normalizedPayMethod = normalizePayMethodInput(carrier, input.payMethod, input.paymentWayCode, defaultPay);
      const merged = {
        ...input,
        ...(effectiveReference ? {reference: effectiveReference} : {}),
        payMethod: normalizedPayMethod,
        recipient: cleanRecipient,
        sender: {...config.sender, ...senderPatch},
        monthlyAccount: input.monthlyAccount || (carrier === 'sf' ? config.sf.monthlyAccount : config.jd.monthlyAccount),
      };
      if (carrier === 'jd' && resolveJdBookChannel(merged) === 'web') {
        // Cash / receiver-pay: a local dry fill of JD's web form; nothing is sent.
        const filled = await this.jdWebChannel().preview(merged);
        const preview = await this.safety.createPreview('draft', {
          carrier,
          channel: WEB_CHANNEL,
          reference: effectiveReference,
          shipment: merged,
          webPreview: filled,
        }, {source});
        return {
          draftId: preview.id,
          expiresAt: new Date(preview.expiresAt).toISOString(),
          commitExpiresAt: null,
          source,
          carrier,
          channel: WEB_CHANNEL,
          reference: effectiveReference,
          quote: null,
          summary: filled,
        };
      }
      const {result, commitToken, commitExpiresAt, notice, plan} = await this.runStepMachine(endpoint, {
        shipment: merged,
        authorized: true,
        alsLocal: true,
      });
      if (result && (BLOCKED_PREPARE_STATES.has(result.state) || result.state === 'sender_district_unresolved' || (result.ok === false && !commitToken))) {
        throw codeError(result.state || result.code || 'prepare_failed', {
          carrier,
          ...(result.reason ? {reason: result.reason} : {}),
          ...(result.missing ? {missing: result.missing} : {}),
          ...(result.detail ? {detail: result.detail} : {}),
          summary: result,
        });
      }
      const finalReference = effectiveReference || result.reference || null;
      const preview = await this.safety.createPreview('draft', {
        carrier,
        reference: finalReference,
        shipment: merged,
        commitToken: commitToken || null,
        workerPrepared: result,
      }, {source});

      return {
        draftId: preview.id,
        expiresAt: new Date(preview.expiresAt).toISOString(),
        commitExpiresAt,
        source,
        carrier,
        reference: finalReference,
        quote: result.quote || null,
        summary: result.summary || result,
        notice,
        plan,
      };
    });
  }

  async commitShipment({draftId, auto = false}) {
    return withLocalLock(this.dataDir, 'state', async () => {
      const config = await this.getConfig();
      const existingPreview = await this.safety.getPreview(draftId);
      if (!existingPreview || existingPreview.kind !== 'draft') {
        throw codeError('preview_not_found');
      }

      // Idempotent replay for already-committed drafts.
      if (existingPreview.status === 'committed' && existingPreview.commitResult != null) {
        return {...existingPreview.commitResult, replayed: true};
      }
      // Mid-flight / interrupted draft: never re-submit.
      if (['preparing', 'submitting', 'book_uncertain'].includes(existingPreview.status)) {
        return {
          result: {
            state: 'book_uncertain',
            draftId,
            carrier: existingPreview.payload?.carrier || null,
            reference: existingPreview.payload?.reference || null,
            outcomeUnknown: true,
          },
          replayed: true,
        };
      }

      // Security invariant: pasted-chat drafts from /desk NEVER auto-commit.
      let autoReservedHkd = null;
      if (auto) {
        if (existingPreview.source === 'desk_chat') {
          throw codeError('desk_chat_cannot_auto_commit');
        }
        if (config.approvalMode !== 'auto') {
          const err = new Error('auto_commit_disabled_in_local_config');
          err.code = 'approval_required';
          throw err;
        }
        // A missing quote must mean "needs confirmation", never "HK$0" against the daily cap.
        const quoted = quoteAmountHkd(existingPreview.payload?.workerPrepared?.quote);
        if (quoted == null) {
          const err = new Error('auto_commit_requires_quote');
          err.code = 'approval_required';
          throw err;
        }
        if (!isPendingPreview(existingPreview) || Date.now() > existingPreview.expiresAt) {
          throw codeError('preview_already_used');
        }
        await this.safety.checkAndRecordAutoCommit({
          estimatedHkd: quoted,
          autoLimits: config.autoLimits,
        });
        autoReservedHkd = quoted;
      }

      const claimed = await this.safety.beginPreview(draftId, 'draft');
      if (claimed.replayed) return {...claimed.commitResult, replayed: true};
      if (claimed.inFlight) {
        return {
          result: {
            state: 'book_uncertain',
            draftId,
            carrier: claimed.record.payload?.carrier || null,
            reference: claimed.record.payload?.reference || null,
            outcomeUnknown: true,
          },
          replayed: true,
        };
      }

      const payload = claimed.record.payload;
      if (payload.channel === WEB_CHANNEL) return this._commitJdWeb(payload, draftId);
      const {carrier, shipment, commitToken, workerPrepared} = payload;
      const reference = payload.reference || (carrier === 'sf' ? mintSfAutoReference() : null);
      if (reference) {
        await this.safety.assertNotDuplicateOrUncertain(carrier, reference);
        await this.safety.saveJob(carrier, reference, {state: 'submitting', draftId});
      }

      const endpoint = carrier === 'sf' ? '/v1/sf/door/commit' : '/v1/jd/app/commit';
      await this.safety.transitionPreview(draftId, 'submitting');
      try {
        const commitPayload = commitToken
          ? {commitToken, authorized: true}
          : {shipment, prepared: workerPrepared, authorized: true};
        const {result, notice, plan} = await this.runStepMachine(endpoint, commitPayload);
        const waybillNo = result?.waybillNo || result?.trackingCode || result?.deliveryId || null;
        const appointmentNo = result?.appointmentNo || null;
        const bizModel = result?.bizModel || workerPrepared?.bizModel || null;
        const traderCode = result?.traderCode || workerPrepared?.traderCode || null;
        const jobRef = reference || (waybillNo ? `${carrier}:${waybillNo}` : null);
        const computedJobKey = jobRef ? jobKey(carrier, jobRef) : null;
        const rawState = result?.state || null;
        const isCommitRefusal = result?.books === false
          || (!waybillNo && !appointmentNo && rawState && !['created', 'created_waybill_pending', 'book_rejected', 'book_uncertain'].includes(rawState));
        const isSfWaybillPending = !isCommitRefusal && carrier === 'sf' && !waybillNo && Boolean(appointmentNo)
          && rawState !== 'book_rejected' && rawState !== 'book_uncertain';

        let normalizedResult = waybillNo && !result?.waybillNo ? {...result, waybillNo} : {...(result || {})};
        if (isCommitRefusal) {
          normalizedResult = {
            ...normalizedResult,
            state: 'book_rejected',
            books: false,
            reason: normalizedResult.reason || rawState || 'commit_refused',
            ...(computedJobKey ? {jobKey: computedJobKey} : {}),
          };
          if (autoReservedHkd != null) {
            await this.safety.releaseAutoCommit({estimatedHkd: autoReservedHkd, parcels: 1}).catch(() => {});
            autoReservedHkd = null;
          }
        } else if (isSfWaybillPending) {
          normalizedResult = {
            ...normalizedResult,
            waybillNo: null,
            appointmentNo,
            state: 'created_waybill_pending',
            ...(computedJobKey ? {jobKey: computedJobKey} : {}),
            next: {
              tool: 'couriermcp_shipment_track',
              args: {carrier: 'sf', appointmentNo, lookupKind: 'order'},
            },
          };
        } else if (computedJobKey && !normalizedResult.jobKey) {
          normalizedResult.jobKey = computedJobKey;
        }

        if (jobRef) {
          if (isCommitRefusal) {
            await this.safety.saveJob(carrier, jobRef, {
              state: 'failed_safe',
              error: normalizedResult.reason || 'commit_refused',
            });
          } else if (rawState === 'book_rejected') {
            if (autoReservedHkd != null) {
              await this.safety.releaseAutoCommit({estimatedHkd: autoReservedHkd, parcels: 1}).catch(() => {});
              autoReservedHkd = null;
            }
            await this.safety.saveJob(carrier, jobRef, {
              state: 'book_rejected',
              error: result.reason || result.message || 'book_rejected',
            });
          } else if (rawState === 'book_uncertain') {
            await this.safety.saveJob(carrier, jobRef, {
              state: 'book_uncertain',
              error: result.reason || result.message || 'book_uncertain',
            });
          } else if (isSfWaybillPending) {
            await this.safety.saveJob(carrier, jobRef, {
              state: 'created_waybill_pending',
              waybillNo: null,
              appointmentNo,
              ...(bizModel ? {bizModel} : {}),
              ...(traderCode ? {traderCode} : {}),
            });
          } else {
            await this.safety.saveJob(carrier, jobRef, {
              state: waybillNo ? 'created' : 'awaiting_print',
              waybillNo,
              appointmentNo,
              ...(carrier === 'jd' ? {channel: APP_CHANNEL} : {}),
              ...(bizModel ? {bizModel} : {}),
              ...(traderCode ? {traderCode} : {}),
            });
          }
        }

        const out = {result: normalizedResult, notice, plan};
        await this.safety.completePreview(draftId, isCommitRefusal ? 'failed_before_send' : 'committed', out);
        return out;
      } catch (err) {
        if (!err?.carrierContacted && autoReservedHkd != null) {
          await this.safety.releaseAutoCommit({estimatedHkd: autoReservedHkd, parcels: 1}).catch(() => {});
          autoReservedHkd = null;
        }
        // Once the carrier may have seen the booking, the reference is permanently locked.
        // Failures before any carrier step (429, Worker 5xx, egress block) are safe to retry.
        if (reference) {
          await this.safety.saveJob(carrier, reference, {
            state: err?.carrierContacted ? 'book_uncertain' : 'failed_safe',
            error: err.message,
          });
        }
        await this.safety.completePreview(
          draftId,
          err?.carrierContacted ? 'book_uncertain' : 'failed_before_send',
          null,
          {error: err?.code || err?.message},
        ).catch(() => {});
        throw err;
      }
    });
  }

  // A web booking only has a local job; its key is the reference or the draft.
  async _commitJdWeb(payload, draftId) {
    const {carrier, shipment} = payload;
    const reference = payload.reference || `web:${draftId}`;
    await this.safety.assertNotDuplicateOrUncertain(carrier, reference);
    await this.safety.saveJob(carrier, reference, {state: 'submitting', draftId, channel: WEB_CHANNEL});
    let clicked = false;
    try {
      const result = await this.jdWebChannel().book(shipment, {
        onSubmitting: async () => {
          clicked = true;
          await this.safety.transitionPreview(draftId, 'submitting');
          await this.safety.saveJob(carrier, reference, {state: 'booking'});
        },
      });
      if (result.state === 'created') {
        await this.safety.saveJob(carrier, reference, {state: 'created', waybillNo: result.waybillNo, channel: WEB_CHANNEL});
        const out = {result: {...result, reference, jobKey: jobKey(carrier, reference)}};
        await this.safety.completePreview(draftId, 'committed', out);
        return out;
      }
      await this.safety.saveJob(carrier, reference, {state: 'book_uncertain', evidence: result.evidence || null});
      const out = {result: {...result, reference, jobKey: jobKey(carrier, reference)}};
      await this.safety.completePreview(draftId, 'committed', out);
      return out;
    } catch (err) {
      const safe = !clicked && err?.notSent === true;
      await this.safety.saveJob(carrier, reference, {state: safe ? 'failed_safe' : 'book_uncertain', error: err?.code || err?.message});
      await this.safety.completePreview(
        draftId,
        safe ? 'failed_before_send' : 'book_uncertain',
        null,
        {error: err?.code || err?.message},
      ).catch(() => {});
      if (err && typeof err === 'object') err.carrierContacted = !safe;
      throw err;
    }
  }

  async _trackJdApp(waybillNo, appointmentNo, lookupKind, page = null, operation = 'track') {
    const {result} = await this.runStepMachine('/v1/jd/app/track', {
      waybillNo,
      appointmentNo,
      lookupKind,
      operation,
      ...(page != null ? {page} : {}),
    });
    const missing = result?.found === false || result?.state === 'not_found';
    return {...result, found: !missing, channel: APP_CHANNEL};
  }

  async trackShipment({carrier, courier, waybillNo = null, appointmentNo = null, jobKey: rawJobKey = null, lookupKind = 'auto', channel = 'auto', page = null} = {}) {
    const targetCarrier = carrier || courier;
    let resolvedWaybill = waybillNo || null;
    let resolvedAppointment = appointmentNo || null;
    let job = null;

    if (rawJobKey) {
      job = (await this.safety.getJobByKey(rawJobKey)) || (targetCarrier ? await this.safety.getJob(targetCarrier, rawJobKey) : null);
      if (!job) throw codeError('job_missing', {jobKey: rawJobKey});
      resolvedWaybill = resolvedWaybill || job.waybillNo || null;
      resolvedAppointment = resolvedAppointment || job.appointmentNo || null;
    }

    if (targetCarrier === 'jd' && lookupKind === 'list') {
      const pageNum = page || 1;
      if (channel === 'web') {
        return {result: await this.jdWebChannel().list(pageNum)};
      }
      try {
        const out = await this.runStepMachine('/v1/jd/app/list', {page: pageNum});
        if (channel === 'auto' && out?.result?.state === 'list_unavailable') {
          return {result: await this.jdWebChannel().list(pageNum)};
        }
        return out;
      } catch (err) {
        if (channel === 'auto' && (
          ['jd_app_login_required', 'jd_business_session_required', 'list_unavailable', 'not_found'].includes(err?.code)
          || err?.httpStatus === 404
        )) {
          return {result: await this.jdWebChannel().list(pageNum)};
        }
        throw err;
      }
    }

    if (targetCarrier === 'sf') {
      const sfLookupKind = lookupKind === 'detail' || lookupKind === 'order'
        ? 'order'
        : lookupKind === 'auto'
          ? (resolvedWaybill ? 'waybill' : resolvedAppointment ? 'order' : 'waybill')
          : lookupKind;
      const out = await this.runStepMachine('/v1/sf/door/track', {
        waybillNo: resolvedWaybill,
        appointmentNo: resolvedAppointment,
        lookupKind: sfLookupKind,
        ...(page != null ? {page} : {}),
      });
      // Backfill waybillNo on a created_waybill_pending local job when SF allocates it.
      const discovered = out?.result?.waybillNo || out?.result?.trackingCode || null;
      if (discovered && job?.state === 'created_waybill_pending' && job.reference) {
        await this.safety.saveJob('sf', job.reference, {state: 'created', waybillNo: discovered}).catch(() => {});
      }
      return out;
    }

    if (targetCarrier !== 'jd') {
      throw codeError('validation_error', {reason: 'carrier'});
    }

    const operation = lookupKind === 'detail' || lookupKind === 'order' ? 'detail' : 'track';
    if (channel === 'app') {
      return this.runStepMachine('/v1/jd/app/track', {
        waybillNo: resolvedWaybill,
        appointmentNo: resolvedAppointment,
        lookupKind,
        operation,
        ...(page != null ? {page} : {}),
      });
    }
    if (channel === 'web') {
      return {result: await this.jdWebChannel().track(resolvedWaybill)};
    }
    if (channel === 'portal') {
      const found = await this.jdPortalChannel().lookup(resolvedWaybill);
      return {result: {...found, found: found.state === 'found'}};
    }
    if (operation === 'detail' || !resolvedWaybill) {
      return this.runStepMachine('/v1/jd/app/track', {
        waybillNo: resolvedWaybill,
        appointmentNo: resolvedAppointment,
        lookupKind,
        operation,
        ...(page != null ? {page} : {}),
      });
    }

    // Track-first: run all channels inside trackFirst so an unauthenticated/failed
    // jd.app falls through cleanly to jd.web_send and jd.portal.
    const localJob = job || (await this.safety.findJobByWaybill(resolvedWaybill));
    const app = {channel: APP_CHANNEL, lookup: code => this._trackJdApp(code, resolvedAppointment, lookupKind, page, operation)};
    const web = {channel: WEB_CHANNEL, lookup: code => this.jdWebChannel().track(code)};
    const portal = {
      channel: PORTAL_CHANNEL,
      lookup: async code => {
        const found = await this.jdPortalChannel().lookup(code);
        return {...found, found: found.state === 'found'};
      },
    };
    const preferredWeb = localJob?.channel === WEB_CHANNEL || localJob?.bookChannel === 'web';
    const order = preferredWeb ? [web, app, portal] : [app, web, portal];
    return {result: await trackFirst(resolvedWaybill, order)};
  }

  async previewCancel({
    carrier,
    courier,
    waybillNo = null,
    appointmentNo = null,
    jobKey: rawJobKey = null,
    channel = 'auto',
    reason = 'Merchant cancelled',
    pickupType = null,
    bizModel = null,
    traderCode = null,
  } = {}) {
    const targetCarrier = carrier || courier;
    if (targetCarrier !== 'sf' && targetCarrier !== 'jd') {
      throw codeError('validation_error', {reason: 'carrier'});
    }

    let job = null;
    if (rawJobKey) {
      job = (await this.safety.getJobByKey(rawJobKey)) || (await this.safety.getJob(targetCarrier, rawJobKey));
      if (!job) throw codeError('job_missing', {jobKey: rawJobKey});
      if (job.carrier && job.carrier !== targetCarrier) throw codeError('cancel_target_mismatch', {reason: 'carrier_mismatch'});
    } else if (waybillNo) {
      job = await this.safety.findJobByWaybill(waybillNo);
    } else if (appointmentNo) {
      job = await this.safety.findJobByAppointment(appointmentNo);
    }

    if (job) {
      if (waybillNo && job.waybillNo && waybillNo !== job.waybillNo) {
        throw codeError('cancel_target_mismatch', {field: 'waybillNo'});
      }
      if (appointmentNo && job.appointmentNo && appointmentNo !== job.appointmentNo) {
        throw codeError('cancel_target_mismatch', {field: 'appointmentNo'});
      }
      if (rawJobKey && waybillNo && !job.waybillNo) {
        throw codeError('cancel_target_mismatch', {field: 'waybillNo'});
      }
    }

    const resolvedWaybill = waybillNo || job?.waybillNo || null;
    const resolvedAppointment = appointmentNo || job?.appointmentNo || null;
    const resolvedJobKey = job?.jobKey || rawJobKey || null;
    const resolvedBizModel = bizModel || job?.bizModel || null;
    const resolvedTraderCode = traderCode || job?.traderCode || null;

    let resolvedChannel = null;
    if (targetCarrier === 'jd') {
      if (channel === 'web' || channel === WEB_CHANNEL) {
        resolvedChannel = WEB_CHANNEL;
      } else if (channel === 'app' || channel === APP_CHANNEL) {
        resolvedChannel = APP_CHANNEL;
      } else if (job?.channel === WEB_CHANNEL || job?.bookChannel === 'web') {
        resolvedChannel = WEB_CHANNEL;
      } else {
        const ch = await this.sessions.assessChannels();
        if (!ch['jd.app']?.active && ch['jd.web_send']?.active) resolvedChannel = WEB_CHANNEL;
      }
    }

    const resolvedPickupType = targetCarrier === 'sf' ? (pickupType || '1') : pickupType;
    const preview = await this.safety.createPreview('cancel', {
      carrier: targetCarrier,
      jobKey: resolvedJobKey,
      waybillNo: resolvedWaybill,
      appointmentNo: resolvedAppointment,
      reason,
      channel: resolvedChannel,
      pickupType: resolvedPickupType,
      bizModel: resolvedBizModel,
      traderCode: resolvedTraderCode,
    });
    return {
      cancelPreviewId: preview.id,
      expiresAt: new Date(preview.expiresAt).toISOString(),
      carrier: targetCarrier,
      ...(resolvedJobKey ? {jobKey: resolvedJobKey} : {}),
      waybillNo: resolvedWaybill,
      appointmentNo: resolvedAppointment,
      ...(resolvedChannel ? {channel: resolvedChannel} : {}),
    };
  }

  async commitCancel({cancelPreviewId}) {
    return withLocalLock(this.dataDir, 'state', async () => {
      const claimed = await this.safety.beginPreview(cancelPreviewId, 'cancel');
      if (claimed.replayed) return {...claimed.commitResult, replayed: true};
      if (claimed.inFlight) {
        if (claimed.record.commitResult != null) {
          return {...claimed.record.commitResult, replayed: true};
        }
        return {
          result: {
            state: 'cancel_unverified',
            cancelPreviewId,
            carrier: claimed.record.payload?.carrier || null,
            waybillNo: claimed.record.payload?.waybillNo || null,
            appointmentNo: claimed.record.payload?.appointmentNo || null,
            outcomeUnknown: true,
          },
          replayed: true,
        };
      }

      const {carrier, jobKey: previewJobKey, waybillNo, appointmentNo, reason, channel, pickupType, bizModel, traderCode} = claimed.record.payload;
      const markJobCancelled = async state => {
        const job = (previewJobKey ? await this.safety.getJobByKey(previewJobKey) : null)
          || (waybillNo ? await this.safety.findJobByWaybill(waybillNo) : null)
          || (appointmentNo ? await this.safety.findJobByAppointment(appointmentNo) : null);
        if (job?.reference) await this.safety.saveJob(carrier, job.reference, {state});
      };

      try {
        if (channel === WEB_CHANNEL) {
          const result = await this.jdWebChannel().cancel(waybillNo);
          const verified = result.state === 'cancelled_verified';
          await markJobCancelled(verified ? 'cancelled' : 'cancel_unverified');
          const out = {result};
          await this.safety.completePreview(cancelPreviewId, verified ? 'committed' : 'cancel_unverified', out);
          return out;
        }

        const endpoint = carrier === 'sf' ? '/v1/sf/door/cancel' : '/v1/jd/app/cancel';
        const payload = {
          waybillNo,
          appointmentNo,
          reason,
          ...(carrier === 'sf' ? {pickupType: pickupType || '1'} : {}),
          ...(bizModel ? {bizModel} : {}),
          ...(traderCode ? {traderCode} : {}),
        };
        let out;
        try {
          out = await this.runStepMachine(endpoint, payload);
        } catch (err) {
          if (carrier === 'jd' && waybillNo && ['jd_app_login_required', 'jd_business_session_required'].includes(err?.code)) {
            const ch = await this.sessions.assessChannels();
            if (ch['jd.web_send']?.active) {
              const result = await this.jdWebChannel().cancel(waybillNo);
              const verified = result.state === 'cancelled_verified';
              await markJobCancelled(verified ? 'cancelled' : 'cancel_unverified');
              const webOut = {result};
              await this.safety.completePreview(cancelPreviewId, verified ? 'committed' : 'cancel_unverified', webOut);
              return webOut;
            }
          }
          throw err;
        }
        const st = out?.result?.state;
        const cancelledOk = out?.result?.cancelled === true || st === 'cancelled' || st === 'cancelled_verified'
          || (out?.result && out.result.ok !== false && !['cancel_failed', 'cancel_rejected', 'cancel_unverified', 'cancel_unresolved'].includes(st));
        if (cancelledOk) {
          await markJobCancelled('cancelled');
          await this.safety.completePreview(cancelPreviewId, 'committed', out);
        } else if (st === 'cancel_unverified' || st === 'cancel_unresolved') {
          await markJobCancelled('cancel_unverified');
          await this.safety.completePreview(cancelPreviewId, 'cancel_unverified', out);
        } else {
          await this.safety.completePreview(cancelPreviewId, 'committed', out);
        }
        return out;
      } catch (err) {
        if (err?.carrierContacted) {
          await markJobCancelled('cancel_unverified').catch(() => {});
          await this.safety.completePreview(cancelPreviewId, 'cancel_unverified', null, {error: err?.code || err?.message}).catch(() => {});
        } else {
          await this.safety.completePreview(cancelPreviewId, 'failed_before_send', null, {error: err?.code || err?.message}).catch(() => {});
        }
        throw err;
      }
    });
  }

  /**
   * SF half-page label pages for a booking. The Worker prepares and signs the
   * requests; the final page-image response is localOnly and never leaves
   * this machine. Returns {state: 'label_ready', pages} or label_unavailable.
   */
  async fetchSfLabel({appointmentNo = null, waybillNo = null} = {}) {
    let appointment = appointmentNo;
    if (!appointment && waybillNo) appointment = (await this.safety.findJobByWaybill(waybillNo))?.appointmentNo || null;
    if (!appointment && !waybillNo) {
      const err = new Error('waybill_or_appointment_required');
      err.code = 'label_unavailable';
      err.reason = 'waybill_or_appointment_required';
      throw err;
    }
    const {result} = await this.runStepMachine('/v1/sf/label/prepare', {
      ...(appointment ? {appointmentNo: appointment} : {}),
      ...(waybillNo ? {waybillNo} : {}),
    });
    if (!result?.localOnly) {
      if (result?.state === 'label_ready') return {state: 'label_ready', waybillNo: result.waybillNo || waybillNo, pages: result.pages || []};
      return {state: 'label_unavailable', reason: result?.reason || 'label_unavailable', waybillNo: result?.waybillNo || waybillNo};
    }
    const body = result.body && typeof result.body === 'object' ? result.body : null;
    const pages = Array.isArray(body?.obj) ? body.obj : [];
    if (!body?.success || !pages.length) return {state: 'label_unavailable', reason: 'parse_failed', waybillNo};
    return {state: 'label_ready', waybillNo, pages};
  }

  async resolveHkDistrict(address) {
    return this.runStepMachine('/v1/address/resolve-hk', {address});
  }

  async searchSfPoints({code = '', query = '', district = '', type = 'all', limit = 10} = {}) {
    const wc = await this.workerClient();
    const {data} = await wc.post('/v1/sf/points/search', {
      ...(code ? {code: String(code).slice(0, 24)} : {}),
      ...(query ? {query: String(query).slice(0, 100)} : {}),
      ...(district ? {district: String(district).slice(0, 40)} : {}),
      ...(type ? {type: String(type).slice(0, 16)} : {}),
      ...(limit != null ? {limit: Number(limit)} : {}),
    });
    return data?.result || {updatedAt: '', total: 0, points: []};
  }

  // Ergonomic aliases matching courier-mcp naming
  shipmentDraft(input, opts) { return this.draftShipment(input, opts); }
  shipmentCommit(args) { return this.commitShipment(args); }
  shipmentTrack(args) { return this.trackShipment(args); }
  shipmentList(args) { return this.listShipments(args); }
  cancelPreview(args) { return this.previewCancel(args); }
  cancelCommit(args) { return this.commitCancel(args); }
  getAuthStatus(args) { return this.authStatus(args); }
  renewAuth(args) { return this.authRenew(args); }
}
