import {mkdir, readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {CLIENT_VERSION, atomicWriteJson} from './config-store.mjs';
import {
  E2eeKeyStore, decryptBox, decryptCustomerOrder, derivePhoneKeys, encryptBox, fromB64u, importAesKey,
  importHmacKey, importPrivateKey, newPhoneCredentials, rotateStatusKey, rpcAad, statusAad, verifyLinkMac,
  buildPairingUrl, PAIRING_TTL_MS,
} from './e2ee.mjs';
import {quoteAmountHkd} from './engine.mjs';
import {assertCleanWorkerEgress, egressBlockedResult} from './egress-guard.mjs';
import {normalizeHkDistrict} from './hk-district.mjs';
import {acquireRefreshedLock, withLocalLock, withLocalLockRetry} from './locks.mjs';
import {runtimePaths} from './paths.mjs';
import {purgeLocalPii} from './privacy.mjs';
import {MCP_CAP, RemoteMcpHost, SF_PICKUP_CAP, toolError} from './remote-mcp.mjs';
import {normalizeSfPointCode} from './sf-points-guard.mjs';
import {resolveJdBookChannel} from '../carriers/jd-web.mjs';
import {PrintJournal} from '../print/paper-guard.mjs';
import {createHalfPagePrinter} from '../print/pipeline.mjs';
import {evaluateUpdateState} from '../setup/update.mjs';

export const RPC_MAX_SKEW_MS = 120 * 1000;
const SEEN_RPC_MS = 10 * 60 * 1000;
const RESTART_SKEW_MS = 5000;
const PING_MS = 25 * 1000;
const PONG_TIMEOUT_MS = 60 * 1000;
// With a healthy socket the HTTP poll is only a safety backstop: 48 polls/day instead of 1,440.
const WS_CATCH_UP_MS = 30 * 60 * 1000;
const UPGRADE_RECHECK_MS = 60 * 60 * 1000;
const SF_RENEW_COOLDOWN_MS = 10 * 60 * 1000;
const PRIVACY_PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LOCAL_MAINTENANCE_MS = 60 * 1000;
const LINK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const CALL_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const HK_PHONE_RE = /^[4-9]\d{7}$/;

// Jobs a phone may still approve, cancel or retry.
const OPEN_STATES = new Set(['received', 'awaiting_confirmation', 'blocked_session', 'failed_safe']);

function codeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function validateCustomerPayload(payload) {
  const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
  if (!payload || payload.v !== 1) throw codeError('decrypt_failed', 'Unsupported order payload version.');
  if (!text(payload.name, 60)) throw codeError('decrypt_failed', 'Recipient name is missing.');
  if (typeof payload.phone !== 'string' || !HK_PHONE_RE.test(payload.phone)) throw codeError('decrypt_failed', 'Recipient phone must be an 8-digit HK mobile number.');
  const rawMode = payload.deliveryMode == null ? null : String(payload.deliveryMode).trim();
  if (rawMode != null && rawMode !== 'door' && rawMode !== 'self_pickup') throw codeError('decrypt_failed', 'Unsupported deliveryMode.');
  const rawCode = payload.pickupPointCode == null ? '' : String(payload.pickupPointCode).trim();
  let pickupPointCode = null;
  if (rawCode) {
    if (rawCode.length > 24) throw codeError('decrypt_failed', 'Pickup point code is too long.');
    const normalized = normalizeSfPointCode(rawCode);
    if (!normalized) throw codeError('decrypt_failed', 'Invalid SF pickup point code.');
    pickupPointCode = normalized;
  }
  const deliveryMode = rawMode || (pickupPointCode ? 'self_pickup' : 'door');
  if (deliveryMode === 'self_pickup' && !pickupPointCode) {
    throw codeError('decrypt_failed', 'Self-pickup orders require a valid pickupPointCode.');
  }
  if (deliveryMode === 'door') {
    if (!text(payload.district, 40)) throw codeError('decrypt_failed', 'District is missing.');
    if (!text(payload.address, 300)) throw codeError('decrypt_failed', 'Address is missing.');
  } else {
    if (payload.district != null && (typeof payload.district !== 'string' || payload.district.length > 40)) throw codeError('decrypt_failed', 'District is invalid.');
    if (payload.address != null && (typeof payload.address !== 'string' || payload.address.length > 300)) throw codeError('decrypt_failed', 'Address is too long.');
  }
  if (payload.remark != null && (typeof payload.remark !== 'string' || payload.remark.length > 300)) throw codeError('decrypt_failed', 'Remark is too long.');
  const districtRaw = typeof payload.district === 'string' ? payload.district.trim() : '';
  return {
    name: payload.name.trim(),
    phone: payload.phone,
    district: districtRaw ? (normalizeHkDistrict(districtRaw) || districtRaw) : '',
    address: typeof payload.address === 'string' ? payload.address.trim() : '',
    deliveryMode,
    ...(pickupPointCode ? {pickupPointCode} : {}),
    remark: payload.remark ? payload.remark.trim() : '',
    submittedAt: Number.isFinite(payload.submittedAt) ? payload.submittedAt : null,
  };
}

/**
 * Auto-print gate, decided entirely on this PC. Every check must pass:
 * 1. local config approvalMode === 'auto'   2. HMAC-verified link.autoPrintRequested
 * 3. creating phone not revoked              4. quote present (caps are enforced at commit)
 * 5. carrier session fresh AND printer ready 6. pickup point is NOT restricted-access
 */
export function evaluateAutoGate({config, job, keys, quote, sessionActive, printerReady, pickupPoint = null}) {
  const reasons = [];
  if (config?.approvalMode !== 'auto') reasons.push('approval_mode_confirm_each');
  if (job?.link?.autoPrintRequested !== true) reasons.push('link_did_not_request_auto');
  if (job?.createdBy !== 'pc' && keys?.phones?.[job?.createdBy]?.state !== 'active') reasons.push('creator_phone_revoked');
  if (quoteAmountHkd(quote) == null) reasons.push('quote_missing');
  if (!sessionActive) reasons.push('carrier_session_inactive');
  if (!printerReady) reasons.push('printer_not_ready');
  if ((pickupPoint || job?.pickupPoint)?.restricted === true) reasons.push('restricted_pickup_point');
  return {ok: reasons.length === 0, reasons};
}

export function carrierSessionActive(sessions, carrier, {payMethod = null} = {}) {
  if (carrier === 'sf') return sessions?.sf?.website?.state === 'active';
  if (carrier === 'jd') {
    if (payMethod != null) {
      try {
        const channel = resolveJdBookChannel({payMethod});
        return channel === 'web'
          ? sessions?.jd?.web_send?.state === 'active'
          : sessions?.jd?.app?.state === 'active';
      } catch {
        return false;
      }
    }
    return sessions?.jd?.app?.state === 'active';
  }
  return false;
}

export function carrierStatusView(sessions) {
  const expiry = value => (value ? Date.parse(value) || null : null);
  return {
    sf: {active: carrierSessionActive(sessions, 'sf'), expiresAt: expiry(sessions?.sf?.website?.session_expires_at)},
    jd: {
      active: carrierSessionActive(sessions, 'jd'),
      webActive: sessions?.jd?.web_send?.state === 'active',
      expiresAt: expiry(sessions?.jd?.app?.session_expires_at),
      webExpiresAt: expiry(sessions?.jd?.web_send?.session_expires_at),
    },
  };
}

/** Pluggable printer. The default reports not-ready, so nothing is auto-printed without a wired label renderer. */
export const NULL_PRINTER = Object.freeze({
  async ready() { return false; },
  async print() { throw codeError('printer_not_ready', 'No local label printer pipeline is configured.'); },
});

export async function mutateKeyStore(dataDir, fn) {
  const store = new E2eeKeyStore(dataDir);
  return withLocalLockRetry(dataDir, 'e2ee', async () => {
    const state = await store.ensure();
    const result = await fn(state);
    await store.save(state);
    return result;
  });
}

function wsUrl(apiUrl, rid) {
  const url = new URL('/v1/relay/ws', apiUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('rid', rid);
  return url.toString();
}

export class RelayWatcher {
  constructor({
    dataDir, engine, printer = null, WebSocketImpl = globalThis.WebSocket, logger = () => {},
    now = () => Date.now(), intervalMs = 3000, catchUpMs = WS_CATCH_UP_MS, useWebSocket = true,
    localMaintenanceMs = LOCAL_MAINTENANCE_MS, pingMs = PING_MS, pongTimeoutMs = PONG_TIMEOUT_MS, reconnectBaseMs = 1000,
    replaceKey = false,
  }) {
    this.dataDir = dataDir;
    this.engine = engine;
    this.printer = printer || createHalfPagePrinter({dataDir, engine});
    this.remote = new RemoteMcpHost({watcher: this});
    this.seenMcp = new Map();
    this.WebSocketImpl = useWebSocket ? WebSocketImpl : null;
    this.log = logger;
    this.now = now;
    this.intervalMs = intervalMs;
    this.catchUpMs = catchUpMs;
    this.localMaintenanceMs = localMaintenanceMs;
    this.pingMs = pingMs;
    this.pongTimeoutMs = pongTimeoutMs;
    this.reconnectBaseMs = reconnectBaseMs;
    this.replaceKeyPending = Boolean(replaceKey);
    this.lastWsActivityAt = 0;
    this.lastSfRenewAttemptAt = 0;
    this.lastPrivacyPurgeAt = 0;
    this.lastUpdateNoticeAt = 0;
    this.upgradeBlocked = false;
    this.workerVersionPolicy = {minClientVersion: null, latestClientVersion: null};
    this.pingTimer = null;
    this.loopTimer = null;
    this.looping = false;
    this.loopPending = false;
    this.maintaining = false;
    this.paths = runtimePaths(dataDir);
    this.keyStore = new E2eeKeyStore(dataDir);
    this.seenRpcs = new Map();
    this.queued = new Set();
    this.chain = Promise.resolve();
    this.ws = null;
    this.wsReady = false;
    this.stopped = true;
    this.timers = new Set();
  }

  // --- lifecycle ---
  // Loads keys without taking the watch lock (used by `couriermcp pair` while watch runs).
  async init() {
    this.keys = await this.keyStore.ensure();
    this.privateKey = await importPrivateKey(this.keys.privateKeyJwk);
    this.startedAt = this.now();
    return this;
  }

  async start({connect = true} = {}) {
    await this.init();
    this.lock = await acquireRefreshedLock(this.dataDir, 'watch', {owner: {pcInstanceId: this.keys.pcInstanceId}}).catch(err => {
      if (err.code === 'lock_busy') throw codeError('watch_already_running', 'Another `couriermcp watch` is already running for this data directory.', {owner: err.owner});
      throw err;
    });
    this.stopped = false;
    await this.recover();
    if (connect) {
      let startupPolled = false;
      await this.pollOnce().then(() => { startupPolled = true; }).catch(err => this.log('poll_failed', {code: err.code}));
      // Only skip the first hello.ok catch-up if the startup poll above actually succeeded.
      await this.connectSocket({catchUp: !startupPolled});
      this.scheduleLoop(this.wsReady ? this.catchUpMs : this.intervalMs);
      this.schedule(() => this.maintain(), this.localMaintenanceMs);
    }
    return this;
  }

  async stop() {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.loopTimer = null;
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    try { this.ws?.close(1000, 'shutdown'); } catch { /* already closed */ }
    this.ws = null;
    await Promise.all([this.loopRun, this.maintenanceRun].map(run => run?.catch(() => {})));
    await this.chain.catch(() => {});
    await this.lock?.release();
  }

  schedule(fn, ms) {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    timer.unref?.();
    this.timers.add(timer);
    return timer;
  }

  // Only one poll loop timer is ever pending; rescheduling replaces it.
  scheduleLoop(ms) {
    if (this.stopped) return;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.timers.delete(this.loopTimer);
    }
    this.loopTimer = this.schedule(() => {
      this.loopTimer = null;
      this.loop();
    }, ms);
  }

  async loop() {
    if (this.stopped) return;
    if (this.looping) {
      this.loopPending = true;
      return;
    }
    this.looping = true;
      this.loopRun = (async () => {
        await this.pollOnce();
        await this.flushStatuses();
        await this.retryBlocked();
        if (!this.ws && this.keys.rid && !this.upgradeBlocked) await this.connectSocket();
      })();
    try {
      await this.loopRun;
    } catch (err) {
      if (err?.code === 'client_upgrade_required') {
        this.recordVersionPolicy({minClientVersion: err.minClient, latestClientVersion: err.latestClient});
        this.upgradeBlocked = true;
        this.log('client_upgrade_required', {
          currentVersion: CLIENT_VERSION,
          minClient: err.minClient,
          latestClient: err.latestClient,
          command: 'couriermcp update',
        });
      } else if (err?.code === 'pc_key_mismatch') {
        this.log('pc_key_mismatch', {
          hint: 'Another computer key is registered for this shop. If replacing a previous PC, run `couriermcp watch --replace-key` (warning: this revokes all paired phones and remote AI connections and may require waiting 60s if the old PC just stopped).',
        });
      } else {
        this.log('poll_failed', {code: err.code});
      }
    } finally {
      this.looping = false;
    }
    if (this.upgradeBlocked) {
      this.scheduleLoop(UPGRADE_RECHECK_MS);
    } else if (this.loopPending) {
      this.loopPending = false;
      this.scheduleLoop(0);
    } else {
      this.scheduleLoop(this.wsReady ? this.catchUpMs : this.intervalMs);
    }
  }

  // Local-only upkeep between backstop polls: never calls /v1/relay/poll. Without
  // a ready socket the HTTP loop already flushes/retries every intervalMs, while
  // daily local PII retention purging runs regardless of WS vs HTTP-only mode.
  async maintain() {
    if (this.stopped) return;
    if (!this.maintaining && !this.looping) {
      this.maintaining = true;
      this.maintenanceRun = (async () => {
        if (this.wsReady && await this.hasPendingLocalWork()) {
          await this.flushStatuses();
          await this.retryBlocked();
        }
        if (this.now() - this.lastPrivacyPurgeAt >= PRIVACY_PURGE_INTERVAL_MS) {
          this.lastPrivacyPurgeAt = this.now();
          const config = await this.engine.getConfig();
          await purgeLocalPii(this.dataDir, {days: config.retentionDays ?? 30, now: this.now()}).catch(() => {});
        }
      })();
      try {
        await this.maintenanceRun;
      } catch (err) {
        this.log('maintenance_failed', {code: err.code});
      } finally {
        this.maintaining = false;
      }
    }
    this.schedule(() => this.maintain(), this.localMaintenanceMs);
  }

  async hasPendingLocalWork() {
    return (await this.listInbox()).some(job => job.statusDirty || job.state === 'blocked_session');
  }

  async reloadKeys() {
    this.keys = (await this.keyStore.load()) || this.keys;
    return this.keys;
  }

  async canaries() {
    return this.engine.sessions.collectSessionCanaries();
  }

  async worker() {
    return this.engine.workerClient();
  }

  recordVersionPolicy({minClientVersion = null, latestClientVersion = null} = {}) {
    if (minClientVersion) this.workerVersionPolicy.minClientVersion = minClientVersion;
    if (latestClientVersion) this.workerVersionPolicy.latestClientVersion = latestClientVersion;
    const state = this.updateState();
    if (state.updateAvailable && this.now() - this.lastUpdateNoticeAt >= PRIVACY_PURGE_INTERVAL_MS) {
      this.lastUpdateNoticeAt = this.now();
      this.log('client_update_available', {
        currentVersion: state.currentVersion,
        latestClientVersion: state.latestClientVersion,
        minClientVersion: state.minClientVersion,
        command: state.command,
      });
    }
  }

  updateState() {
    return evaluateUpdateState({
      currentVersion: CLIENT_VERSION,
      minClientVersion: this.workerVersionPolicy.minClientVersion,
      latestClientVersion: this.workerVersionPolicy.latestClientVersion,
    });
  }

  async pcBody() {
    const config = await this.engine.getConfig();
    return {
      pcInstanceId: this.keys.pcInstanceId,
      pc: {
        kid: this.keys.kid,
        publicKeyJwk: this.keys.publicKeyJwk,
        shopName: config.shopName || '',
        ...(this.replaceKeyPending ? {replaceKey: true} : {}),
      },
      caps: [MCP_CAP, SF_PICKUP_CAP],
      clientVersion: CLIENT_VERSION,
    };
  }

  async post(path, body) {
    const wc = await this.worker();
    const {data, minClient, latestClient} = await wc.post(path, {v: 1, ...body});
    if (minClient || latestClient) this.recordVersionPolicy({minClientVersion: minClient, latestClientVersion: latestClient});
    return data;
  }

  // Register-only poll (maxOrders 0): leases nothing and takes no RPCs, so it
  // is safe while another process is the active watcher.
  async ensureRid() {
    const data = await this.post('/v1/relay/poll', {...(await this.pcBody()), waitMs: 0, maxOrders: 0});
    await this.rememberRid(data.rid);
    return this.keys.rid;
  }

  async rememberRid(rid) {
    if (!rid || rid === this.keys.rid) return;
    await mutateKeyStore(this.dataDir, state => { state.rid = rid; });
    await this.reloadKeys();
  }

  async pollOnce() {
    const data = await this.post('/v1/relay/poll', {...(await this.pcBody()), waitMs: 0, maxOrders: 10});
    this.upgradeBlocked = false;
    if (data.pcKeyStatus === 'replaced') {
      this.replaceKeyPending = false;
      this.log('pc_key_replaced', {note: 'Previously paired phones and remote AI connections were revoked; pair them again.'});
    }
    if (data.minClientVersion || data.latestClientVersion) {
      this.recordVersionPolicy({minClientVersion: data.minClientVersion, latestClientVersion: data.latestClientVersion});
    }
    await this.rememberRid(data.rid);
    await this.handleWork(data);
    return data;
  }

  // --- crash recovery ---
  async recover() {
    try {
      await withLocalLock(this.dataDir, 'state', () => this.engine.safety.recoverInterruptedJobs());
    } catch (err) {
      if (err.code !== 'lock_busy') throw err;
      this.log('recover_deferred', {reason: 'state_lock_busy'});
    }
    await this.engine.batch?.recoverInterrupted?.(this.engine.safety).catch(err => this.log('batch_recover_failed', {code: err.code}));
    await withLocalLockRetry(this.dataDir, 'printer', () => new PrintJournal(this.dataDir).recover()).catch(err => this.log('print_recover_failed', {code: err.code}));
    await this.remote.recover();
    for (const job of await this.listInbox()) {
      let changed = false;
      if (job.state === 'booking') {
        job.state = 'book_uncertain';
        changed = true;
      }
      if (job.print?.state === 'printing') {
        job.print = {...job.print, state: 'print_uncertain'};
        changed = true;
      }
      if (changed) {
        await this.saveJob(job);
        await this.pushStatus(job, job.print?.state === 'print_uncertain' ? 'print_uncertain' : job.state).catch(() => {});
      }
      if (job.state === 'received') this.enqueue(job.linkId, () => this.process(job.linkId));
    }
  }

  // --- inbox (persist-then-ack; envelopes stay encrypted at rest) ---
  inboxFile(linkId) {
    if (!LINK_ID_RE.test(linkId)) throw codeError('validation_error', 'Invalid linkId.');
    return join(this.paths.inboxDir, `${linkId}.json`);
  }

  async readJob(linkId) {
    try {
      return JSON.parse(await readFile(this.inboxFile(linkId), 'utf8'));
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async saveJob(job) {
    await mkdir(this.paths.inboxDir, {recursive: true, mode: 0o700});
    job.updatedAt = new Date(this.now()).toISOString();
    await atomicWriteJson(this.inboxFile(job.linkId), job, 0o600);
    return job;
  }

  async listInbox() {
    let names = [];
    try {
      names = await readdir(this.paths.inboxDir);
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
    const jobs = [];
    for (const name of names) {
      if (name.endsWith('.json')) {
        const job = await this.readJob(name.slice(0, -5)).catch(() => null);
        if (job) jobs.push(job);
      }
    }
    return jobs;
  }

  // --- incoming work ---
  async handleWork(data) {
    const rpcs = Array.isArray(data?.rpcs) ? data.rpcs : [];
    const orders = Array.isArray(data?.orders) ? data.orders : [];
    const mcpCalls = Array.isArray(data?.mcpCalls) ? data.mcpCalls : [];
    const rpcDone = Promise.all(rpcs.map(rpc => this.handleRpc(rpc).catch(err => this.log('rpc_failed', {code: err.code}))));
    const mcpDone = Promise.all(mcpCalls.map(frame => this.handleMcpCall(frame).catch(err => this.log('mcp_failed', {code: err.code}))));
    for (const order of orders) await this.receiveOrder(order).catch(err => this.log('order_receive_failed', {linkId: order?.linkId, code: err.code}));
    await rpcDone;
    await mcpDone;
  }

  async linkKeyFor(createdBy) {
    if (createdBy === 'pc') return importHmacKey(fromB64u(this.keys.pcLinkKeyB64u));
    const phone = this.keys.phones?.[createdBy];
    if (!phone || phone.state !== 'active') return null;
    return (await derivePhoneKeys(fromB64u(phone.rootKeyB64u), this.keys.rid, createdBy)).kLink;
  }

  async verifyOrder(order) {
    if (order.link?.kid !== this.keys.kid || order.envelope?.kid !== this.keys.kid) return {reason: 'decrypt_failed'};
    const kLink = await this.linkKeyFor(order.createdBy);
    if (!kLink) return {reason: 'phone_revoked'};
    if (!(await verifyLinkMac(kLink, this.keys.rid, order.createdBy, order.link, order.macB64u))) return {reason: 'mac_invalid'};
    try {
      validateCustomerPayload(await this.decryptOrder(order));
    } catch {
      return {reason: 'decrypt_failed'};
    }
    return {reason: null};
  }

  decryptOrder(job) {
    return decryptCustomerOrder(this.privateKey, {rid: this.keys.rid, linkId: job.linkId, link: job.link, kid: this.keys.kid, envelope: job.envelope});
  }

  async receiveOrder(order) {
    if (!LINK_ID_RE.test(order?.linkId || '')) return;
    await this.reloadKeys();
    let job = await this.readJob(order.linkId);
    if (!job) {
      const {reason} = await this.verifyOrder(order);
      job = {
        linkId: order.linkId,
        state: reason ? 'rejected' : 'received',
        reason,
        createdBy: order.createdBy,
        link: order.link,
        macB64u: order.macB64u,
        envelope: reason ? null : order.envelope,
        submittedAt: order.submittedAt,
        receivedAt: new Date(this.now()).toISOString(),
        carrier: null,
        seq: 0,
      };
      await this.saveJob(job);
    }
    const outcome = job.state === 'rejected' ? 'rejected' : 'stored';
    const status = job.seq === 0 ? await this.statusEntry(job, job.state) : null;
    await this.post('/v1/relay/ack', {
      pcInstanceId: this.keys.pcInstanceId,
      acks: [{linkId: job.linkId, leaseId: order.leaseId, outcome, reason: job.reason || null}],
      statuses: status ? [status] : [],
    });
    if (status) await this.markStatusSent(job.linkId);
    this.log('order_received', {linkId: job.linkId, state: job.state});
    if (job.state === 'received') this.enqueue(job.linkId, () => this.process(job.linkId));
  }

  // --- encrypted status summaries ---
  async statusEntry(job, state) {
    job.seq = (job.seq || 0) + 1;
    job.lastStatus = state;
    job.statusDirty = true;
    await this.saveJob(job);
    let recipient = null;
    if (job.envelope) {
      try {
        const p = validateCustomerPayload(await this.decryptOrder(job));
        const verifiedPt = job.pickupPoint || null;
        recipient = {
          name: p.name,
          phone: p.phone,
          district: verifiedPt?.hkDistrict18 || p.district,
          ...(verifiedPt ? {
            deliveryMode: 'self_pickup',
            pickupPointCode: verifiedPt.serviceCode,
            pickupPointName: verifiedPt.name,
            restricted: Boolean(verifiedPt.restricted),
          } : p.pickupPointCode ? {
            deliveryMode: 'self_pickup',
            pickupPointCode: p.pickupPointCode,
          } : {}),
        };
      } catch { /* rejected or unreadable envelope */ }
    }
    const payload = {
      v: 1, linkId: job.linkId, seq: job.seq, state, carrier: job.carrier || null,
      waybillNo: job.waybillNo || null, quoteHkd: job.quoteHkd ?? null, recipient,
    };
    assertCleanWorkerEgress({body: payload, sessionCanaries: await this.canaries()});
    const {statusKid, keyB64u} = this.keys.statusKey;
    const box = await encryptBox(await importAesKey(fromB64u(keyB64u)), statusAad(this.keys.rid, job.linkId, statusKid, job.seq), payload);
    return {linkId: job.linkId, seq: job.seq, statusKid, box};
  }

  async markStatusSent(linkId) {
    const job = await this.readJob(linkId);
    if (job) {
      job.statusDirty = false;
      await this.saveJob(job);
    }
  }

  async pushStatus(job, state) {
    const status = await this.statusEntry(job, state);
    await this.post('/v1/relay/ack', {pcInstanceId: this.keys.pcInstanceId, statuses: [status]});
    await this.markStatusSent(job.linkId);
  }

  async flushStatuses() {
    for (const job of await this.listInbox()) {
      if (job.statusDirty) await this.pushStatus(job, job.lastStatus || job.state).catch(() => {});
    }
  }

  jobPayMethod(job, config) {
    return job?.link?.payMethod || (job?.carrier === 'sf' ? config?.sf?.defaultPayWay : config?.jd?.defaultPayMethod) || 'sender';
  }

  async retryBlocked() {
    const config = await this.engine.getConfig();
    const inbox = await this.listInbox();
    const blocked = inbox.filter(job => job.state === 'blocked_session');
    if (!blocked.length) return;
    let sessions = await this.engine.sessions.assessStatus();
    if (
      blocked.some(job => job.carrier === 'sf')
      && !carrierSessionActive(sessions, 'sf')
      && typeof this.engine.ensureSfWebsiteSession === 'function'
      && this.now() - this.lastSfRenewAttemptAt >= SF_RENEW_COOLDOWN_MS
    ) {
      this.lastSfRenewAttemptAt = this.now();
      await this.engine.ensureSfWebsiteSession().catch(() => null);
      sessions = await this.engine.sessions.assessStatus();
    }
    for (const job of blocked) {
      try {
        const payMethod = this.jobPayMethod(job, config);
        if (carrierSessionActive(sessions, job.carrier, {payMethod})) {
          this.enqueue(job.linkId, () => this.process(job.linkId));
        }
      } catch (err) {
        this.log('retry_blocked_error', {linkId: job.linkId, code: err?.code});
      }
    }
  }

  // --- order processing (serialized) ---
  enqueue(linkId, fn) {
    if (this.queued.has(linkId)) return this.chain;
    this.queued.add(linkId);
    const run = this.chain.then(async () => {
      this.queued.delete(linkId);
      await fn();
    });
    this.chain = run.catch(err => this.log('job_failed', {linkId, code: err.code}));
    return this.chain;
  }

  retryLater(linkId, fn, ms = 2000) {
    this.schedule(() => this.enqueue(linkId, fn), ms);
  }

  shipmentInput(job, payload, config) {
    const items = Array.isArray(job.link.items) ? job.link.items : [];
    const grams = items.reduce((sum, item) => sum + (item.weightGrams || 0) * item.qty, 0);
    const cargoName = items.map(item => `${item.name}×${item.qty}`).join('、').slice(0, 60) || undefined;
    const payMethod = job.link.payMethod || (job.carrier === 'sf' ? config.sf.defaultPayWay : config.jd.defaultPayMethod) || 'sender';
    return {
      carrier: job.carrier,
      reference: `link:${job.linkId}`,
      payMethod,
      weightKg: grams ? grams / 1000 : undefined,
      cargoName,
      remark: payload.remark || undefined,
      recipient: {
        name: payload.name,
        phone: payload.phone,
        address: payload.address,
        district: payload.district,
        ...(payload.pickupPointCode ? {pickupPointCode: payload.pickupPointCode} : {}),
      },
      items: items.map(item => ({name: item.name, qty: item.qty})),
    };
  }

  async setState(job, state, patch = {}) {
    Object.assign(job, patch, {state});
    await this.saveJob(job);
    await this.pushStatus(job, state).catch(err => this.log('status_push_failed', {linkId: job.linkId, code: err.code}));
    return job;
  }

  /** Drafts a fresh preview; returns null when the job was parked (blocked, busy or failed). */
  async draft(job, config) {
    const payMethod = this.jobPayMethod(job, config);
    let sessions = await this.engine.sessions.assessStatus();
    let sessionActive = carrierSessionActive(sessions, job.carrier, {payMethod});
    if (!sessionActive && job.carrier === 'sf' && typeof this.engine.ensureSfWebsiteSession === 'function') {
      await this.engine.ensureSfWebsiteSession().catch(() => null);
      sessions = await this.engine.sessions.assessStatus();
      sessionActive = carrierSessionActive(sessions, job.carrier, {payMethod});
    }
    if (!sessionActive) {
      const note = job.carrier === 'jd'
        ? (payMethod === 'receiver' || payMethod === 'cash' ? '請喺電腦重新登入京東網頁寄件 (jd.web_send)' : '請喺電腦重新登入京東')
        : '請喺電腦重新登入順豐';
      await this.setState(job, 'blocked_session', {note});
      return null;
    }
    const payload = validateCustomerPayload(await this.decryptOrder(job));
    try {
      const draft = await this.engine.draftShipment(this.shipmentInput(job, payload, config), {source: 'relay'});
      job.quoteHkd = quoteAmountHkd(draft.quote);
      job.pickupPoint = draft.summary?.pickupPoint || null;
      return {draft, sessionActive};
    } catch (err) {
      if (err.code === 'lock_busy') {
        this.retryLater(job.linkId, () => this.process(job.linkId));
        return null;
      }
      if (err.code === 'book_uncertain_locked') {
        await this.setState(job, 'book_uncertain');
        return null;
      }
      if (err.code === 'duplicate_live_job' && err.job?.waybillNo) {
        await this.setState(job, 'booked', {waybillNo: err.job.waybillNo});
        return null;
      }
      await this.setState(job, 'failed_safe', {error: err.code || 'draft_failed'});
      return null;
    }
  }

  async process(linkId) {
    const job = await this.readJob(linkId);
    if (!job || (job.state !== 'received' && job.state !== 'blocked_session')) return;
    const config = await this.engine.getConfig();
    job.carrier = job.link.carrier === 'default' ? config.defaultCarrier || 'sf' : job.link.carrier;
    const drafted = await this.draft(job, config);
    if (!drafted) return;
    await this.reloadKeys();
    const gate = evaluateAutoGate({
      config, job, keys: this.keys, quote: drafted.draft.quote,
      sessionActive: drafted.sessionActive, printerReady: await this.printerReady(),
      pickupPoint: job.pickupPoint || drafted.draft.summary?.pickupPoint || null,
    });
    if (!gate.ok) {
      await this.setState(job, 'awaiting_confirmation', {gateReasons: gate.reasons});
      return;
    }
    await this.commitAndPrint(job, drafted.draft, {auto: true});
  }

  async printerReady() {
    try {
      return Boolean(await this.printer.ready());
    } catch {
      return false;
    }
  }

  async commitAndPrint(job, draft, {auto, via = 'phone'}) {
    const config = await this.engine.getConfig();
    let reservedCounter = null;
    const reservedHkd = job.quoteHkd || 0;
    if (!auto) {
      const remote = via === 'remote';
      const counter = remote ? 'remote_mcp' : 'phone_approve';
      try {
        await this.engine.safety.checkAndRecordAutoCommit({
          estimatedHkd: reservedHkd,
          autoLimits: remote ? config.remoteLimits : config.phoneApproveLimits,
          counter,
        });
        reservedCounter = counter;
      } catch (err) {
        await this.setState(job, 'awaiting_confirmation', {error: err.code});
        return;
      }
    }
    const releaseQuota = async () => {
      if (reservedCounter) {
        const counter = reservedCounter;
        reservedCounter = null;
        await this.engine.safety.releaseAutoCommit({estimatedHkd: reservedHkd, counter}).catch(() => {});
      }
    };
    const previous = job.state;
    job.state = 'booking';
    await this.saveJob(job);
    let result;
    try {
      ({result} = await this.engine.commitShipment({draftId: draft.draftId, auto}));
    } catch (err) {
      if (err.code === 'lock_busy') {
        await releaseQuota();
        job.state = previous;
        await this.saveJob(job);
        if (auto) this.retryLater(job.linkId, () => this.process(job.linkId));
        else this.retryLater(`${job.linkId}:approve`, () => this.approve(job.linkId, {via}));
        return;
      }
      if (['approval_required', 'auto_limit_exceeded', 'preview_already_used', 'preview_expired'].includes(err.code)) {
        await releaseQuota();
        await this.setState(job, 'awaiting_confirmation', {error: err.code});
        return;
      }
      if (!err.carrierContacted) await releaseQuota();
      await this.setState(job, err.carrierContacted ? 'book_uncertain' : 'failed_safe', {error: err.code || 'commit_failed'});
      return;
    }
    if (result?.books === false || result?.state === 'book_rejected' || result?.state === 'failed_safe') {
      await releaseQuota();
      await this.setState(job, 'failed_safe', {error: result.reason || result.message || result.state || 'book_rejected'});
      return;
    }
    if (result?.state === 'book_uncertain') {
      await this.setState(job, 'book_uncertain', {error: result.reason || result.message || 'book_uncertain'});
      return;
    }
    await this.setState(job, 'booked', {waybillNo: result?.waybillNo || null, appointmentNo: result?.appointmentNo || null, error: null});
    await this.print(job, {allowReprint: false});
  }

  // Print journal: printing -> printed. A crash in between becomes print_uncertain
  // on restart, and only an explicit order.reprint prints again.
  async print(job, {allowReprint}) {
    if (!(await this.printerReady())) {
      job.print = {state: 'not_printed', at: new Date(this.now()).toISOString()};
      await this.saveJob(job);
      return;
    }
    if (!allowReprint && job.print && job.print.state !== 'not_printed') return;
    job.print = {state: 'printing', at: new Date(this.now()).toISOString(), attempts: (job.print?.attempts || 0) + 1};
    await this.saveJob(job);
    let payload = null;
    try {
      payload = validateCustomerPayload(await this.decryptOrder(job));
    } catch { /* print without the recipient block */ }
    const outcome = await this.printWaybill({
      linkId: job.linkId, carrier: job.carrier, waybillNo: job.waybillNo, appointmentNo: job.appointmentNo || null,
      items: job.link.items,
      recipient: payload ? {...payload, ...(job.pickupPoint ? {pickupPoint: job.pickupPoint} : {})} : null,
      remark: payload?.remark || null, reference: `link:${job.linkId}`, allowReprint,
    });
    job.print = {...job.print, ...outcome};
    if (outcome.state === 'printed') {
      await this.setState(job, 'printed');
      return;
    }
    await this.saveJob(job);
    await this.pushStatus(job, outcome.state).catch(() => {});
  }

  /**
   * One physical print through the configured printer, mapped to a print
   * state: printed | not_printed (nothing reached the spooler) | print_uncertain.
   */
  async printWaybill(job) {
    const at = new Date(this.now()).toISOString();
    try {
      const result = await this.printer.print(job);
      if (result && result.printed === false) return {state: 'not_printed', reason: result.reason || 'not_printed', at};
      return {state: 'printed', printedAt: at};
    } catch (err) {
      if (err.code === 'already_printed') return {state: 'printed', printedAt: err.previous?.printedAt || at, alreadyPrinted: true};
      // Only the spooler step can leave paper in doubt; it reports print_uncertain.
      if (err.code === 'print_uncertain' || err.code === 'print_job_required') return {state: 'print_uncertain', error: err.code, at};
      return {state: 'not_printed', reason: typeof err.code === 'string' ? err.code.slice(0, 60) : 'print_failed', at};
    }
  }

  async approve(linkId, {via = 'phone'} = {}) {
    const job = await this.readJob(linkId);
    if (!job || !OPEN_STATES.has(job.state)) return;
    const config = await this.engine.getConfig();
    job.carrier = job.carrier || (job.link.carrier === 'default' ? config.defaultCarrier || 'sf' : job.link.carrier);
    const drafted = await this.draft(job, config);
    if (drafted) await this.commitAndPrint(job, drafted.draft, {auto: false, via});
  }

  // --- phone RPC ---
  pruneSeen(now) {
    for (const [id, at] of this.seenRpcs) if (now - at > SEEN_RPC_MS) this.seenRpcs.delete(id);
  }

  async handleRpc({rpcId, phoneId, box}) {
    const now = this.now();
    this.pruneSeen(now);
    if (!LINK_ID_RE.test(rpcId || '') || this.seenRpcs.has(rpcId)) return;
    this.seenRpcs.set(rpcId, now);
    await this.reloadKeys();
    const phone = this.keys.phones?.[phoneId];
    if (!phone || phone.state === 'revoked' || !this.keys.rid) return;
    const keys = await derivePhoneKeys(fromB64u(phone.rootKeyB64u), this.keys.rid, phoneId);
    let request;
    try {
      request = await decryptBox(keys.kP2c, rpcAad('p2c', this.keys.rid, phoneId, rpcId), box);
    } catch {
      return this.log('rpc_rejected', {reason: 'decrypt_failed'});
    }
    let reply;
    try {
      if (request?.v !== 1 || request.rpcId !== rpcId || request.phoneId !== phoneId) throw codeError('rpc_invalid', 'RPC envelope mismatch.');
      if (!Number.isFinite(request.ts) || Math.abs(now - request.ts) > RPC_MAX_SKEW_MS || request.ts < this.startedAt - RESTART_SKEW_MS) {
        throw codeError('rpc_stale', 'RPC timestamp is outside the replay window.');
      }
      if (phone.state === 'pairing' && request.op !== 'pair.claim') throw codeError('pairing_required', 'Finish pairing first.');
      reply = {v: 1, rpcId, ok: true, result: await this.runOp(request.op, request.args || {}, phoneId)};
    } catch (err) {
      reply = {v: 1, rpcId, ok: false, error: {code: err.code || 'rpc_failed', message: err.message, ...(err.current ? {current: err.current} : {})}};
    }
    const canaries = await this.canaries();
    try {
      assertCleanWorkerEgress({body: reply, sessionCanaries: canaries});
    } catch (err) {
      reply = {v: 1, rpcId, ok: false, error: {code: 'egress_blocked', field: String(err.field || '$').slice(0, 200)}};
      assertCleanWorkerEgress({body: reply, sessionCanaries: canaries});
    }
    const replyBox = await encryptBox(keys.kC2p, rpcAad('c2p', this.keys.rid, phoneId, rpcId), reply);
    await this.post('/v1/relay/rpc-reply', {pcInstanceId: this.keys.pcInstanceId, rpcId, box: replyBox});
  }

  // --- remote MCP (AI connections; the Worker already checked the bearer) ---
  async handleMcpCall(frame, {ws = null} = {}) {
    const now = this.now();
    for (const [id, at] of this.seenMcp) if (now - at > SEEN_RPC_MS) this.seenMcp.delete(id);
    const callId = frame?.callId;
    if (!CALL_ID_RE.test(callId || '') || this.seenMcp.has(callId)) return;
    this.seenMcp.set(callId, now);
    if (Number.isFinite(frame.deadlineAt) && Number.isFinite(frame.serverTime) && frame.deadlineAt <= frame.serverTime) return;
    let result;
    try {
      await this.reloadKeys();
      result = await this.remote.call({
        name: frame.call?.name, args: frame.call?.arguments ?? {}, scopes: Array.isArray(frame.scopes) ? frame.scopes : [], agentId: frame.agentId,
      });
    } catch (err) {
      result = toolError('internal_error', 'The shop computer hit an unexpected error.', {retryable: false});
      this.log('mcp_call_failed', {code: err.code});
    }
    const canaries = await this.canaries();
    try {
      assertCleanWorkerEgress({body: result, sessionCanaries: canaries});
    } catch (err) {
      result = egressBlockedResult(err.field);
      assertCleanWorkerEgress({body: result, sessionCanaries: canaries});
    }
    this.log('mcp_call', {tool: frame.call?.name, isError: result.isError === true});
    if (ws && ws === this.ws && this.wsReady) {
      try {
        ws.send(JSON.stringify({v: 1, type: 'mcp_reply', callId, result}));
        return;
      } catch { /* fall back to HTTP */ }
    }
    await this.post('/v1/relay/mcp-reply', {pcInstanceId: this.keys.pcInstanceId, callId, result});
  }

  async runOp(op, args, phoneId) {
    const config = await this.engine.getConfig();
    if (op === 'pair.claim') return this.claimPairing(phoneId, args);
    if (op === 'pc.ping') return {pong: true, serverTime: this.now(), kid: this.keys.kid};
    if (op === 'catalog.get') {
      const sessions = await this.engine.sessions.assessStatus();
      return {
        catalog: await this.engine.products.list(),
        shopDefaults: {carrier: config.defaultCarrier || 'sf', payMethod: config.sf?.defaultPayWay || 'sender'},
        carrierStatus: carrierStatusView(sessions),
        printerReady: await this.printerReady(),
        approvalMode: config.approvalMode,
        kid: this.keys.kid,
        shopName: config.shopName || '',
        statusKey: this.keys.statusKey,
        clientVersion: CLIENT_VERSION,
        update: this.updateState(),
      };
    }
    if (op === 'catalog.save') return {catalog: await this.engine.products.save({baseRev: args.baseRev, items: args.items})};
    if (op === 'order.approve' || op === 'order.cancel' || op === 'order.reprint') {
      if (!LINK_ID_RE.test(args.linkId || '')) throw codeError('validation_error', 'linkId is required.');
      const job = await this.readJob(args.linkId);
      if (!job) throw codeError('not_found', 'That order has not reached the shop computer yet.');
      return this.orderOp(op, job);
    }
    throw codeError('unknown_op', `Unsupported op ${op}.`);
  }

  async orderOp(op, job, {via = 'phone'} = {}) {
    const current = () => ({linkId: job.linkId, state: job.state, waybillNo: job.waybillNo || null, print: job.print?.state || null});
    if (op === 'order.approve') {
      if (!OPEN_STATES.has(job.state)) return {accepted: false, ...current()};
      this.enqueue(`${job.linkId}:approve`, () => this.approve(job.linkId, {via}));
      return {accepted: true, ...current()};
    }
    if (op === 'order.cancel') {
      if (!OPEN_STATES.has(job.state)) throw codeError('cannot_cancel', 'Booked orders can only be cancelled on the shop computer.');
      await this.setState(job, 'cancelled');
      return {accepted: true, ...current()};
    }
    if (!job.waybillNo || !['printed', 'print_uncertain', 'not_printed'].includes(job.print?.state)) {
      throw codeError('cannot_reprint', 'Nothing to reprint for this order.');
    }
    this.enqueue(`${job.linkId}:reprint`, async () => this.print((await this.readJob(job.linkId)) || job, {allowReprint: true}));
    return {accepted: true, ...current()};
  }

  // pair.claim swaps the single-use QR token and root key for fresh ones, so a
  // leaked QR stops working the moment the real phone claims it.
  async claimPairing(phoneId, args) {
    const phone = this.keys.phones[phoneId];
    if (phone.state !== 'pairing') throw codeError('pairing_used', 'This pairing QR code was already used.');
    if (!(phone.pairingExpiresAt > this.now())) throw codeError('pairing_expired', 'This pairing QR code has expired. Run `couriermcp pair` again.');
    const creds = await newPhoneCredentials(this.keys.rid, phoneId);
    await this.post('/v1/relay/phones', {pcInstanceId: this.keys.pcInstanceId, op: 'rotate_token', phone: {phoneId, tokenHashB64u: creds.tokenHashB64u}});
    const label = typeof args.label === 'string' ? args.label.slice(0, 40) : phone.label;
    await mutateKeyStore(this.dataDir, state => {
      state.phones[phoneId] = {...state.phones[phoneId], state: 'active', label, rootKeyB64u: creds.rootKeyB64u, claimedAt: new Date(this.now()).toISOString(), pairingExpiresAt: null};
    });
    await this.reloadKeys();
    const config = await this.engine.getConfig();
    return {
      phoneId, phoneToken: creds.phoneToken, rootKeyB64u: creds.rootKeyB64u, rid: this.keys.rid,
      kid: this.keys.kid, shopName: config.shopName || '', statusKey: this.keys.statusKey,
    };
  }

  // --- WebSocket (primary channel; HTTP poll is the catch-up fallback) ---
  async connectSocket({catchUp = true} = {}) {
    if (this.stopped || !this.WebSocketImpl || !this.keys.rid || this.ws) return;
    let ws;
    try {
      const {apiUrl} = await this.engine.getConfig();
      if (this.ws) return;
      ws = new this.WebSocketImpl(wsUrl(apiUrl || 'https://api.couriermcp.com', this.keys.rid));
    } catch (err) {
      return this.log('ws_failed', {code: err.code});
    }
    this.ws = ws;
    let closed = false;
    const handleClose = () => {
      if (closed) return;
      closed = true;
      clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.ws !== ws) return;
      const wasReady = this.wsReady;
      this.wsReady = false;
      this.ws = null;
      if (this.stopped) return;
      this.wsBackoff = Math.min(60000, (this.wsBackoff || this.reconnectBaseMs) * 2);
      this.schedule(() => this.connectSocket(), this.wsBackoff);
      // The pending loop may be a 30-minute backstop; fall back to HTTP polling now.
      if (wasReady) this.scheduleLoop(this.intervalMs);
    };
    ws.onopen = async () => {
      this.lastWsActivityAt = this.now();
      try {
        const config = await this.engine.getConfig();
        const hello = {v: 1, type: 'hello', apiKey: config.apiKey, ...(await this.pcBody())};
        assertCleanWorkerEgress({body: hello, sessionCanaries: await this.canaries()});
        ws.send(JSON.stringify(hello));
      } catch (err) {
        this.log('ws_hello_failed', {code: err.code});
        try { ws.close(); } catch { /* ignore */ }
      }
    };
    ws.onmessage = event => {
      this.lastWsActivityAt = this.now();
      if (event.data === 'pong') return;
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.type === 'hello.ok') {
        this.wsReady = true;
        this.wsBackoff = 0;
        this.upgradeBlocked = false;
        if (msg.pcKeyStatus === 'replaced') {
          this.replaceKeyPending = false;
          this.log('pc_key_replaced', {note: 'Previously paired phones and remote AI connections were revoked; pair them again.'});
        }
        if (msg.minClientVersion || msg.latestClientVersion) {
          this.recordVersionPolicy({minClientVersion: msg.minClientVersion, latestClientVersion: msg.latestClientVersion});
        }
        clearInterval(this.pingTimer);
        // A half-open socket never fires onclose, so a missing pong is treated as a drop.
        this.pingTimer = setInterval(() => {
          if (this.now() - this.lastWsActivityAt > this.pongTimeoutMs) {
            this.log('ws_pong_timeout', {});
            try { ws.close(4000, 'pong_timeout'); } catch { /* already closed */ }
            handleClose();
            return;
          }
          try { ws.send('ping'); } catch { /* closed */ }
        }, this.pingMs);
        this.pingTimer.unref?.();
        this.log('ws_connected', {reconnect: catchUp});
        // Recover anything missed while disconnected, then push the backstop out.
        if (catchUp) this.loop();
        else this.scheduleLoop(this.catchUpMs);
      } else if (msg.type === 'work') {
        this.handleWork(msg).catch(err => this.log('work_failed', {code: err.code}));
      } else if (msg.type === 'mcp_call') {
        // Ack before any work: the Worker answers pc_offline after 3 s without it.
        if (CALL_ID_RE.test(msg.callId || '')) {
          try { ws.send(JSON.stringify({v: 1, type: 'mcp_ack', callId: msg.callId})); } catch { /* closed */ }
        }
        this.handleMcpCall(msg, {ws}).catch(err => this.log('mcp_failed', {code: err.code}));
      } else if (msg.type === 'mcp_reply.result') {
        if (msg.delivered === false) this.log('mcp_reply_late', {callId: msg.callId});
      } else if (msg.type === 'error') {
        if (msg.error?.code === 'client_upgrade_required') {
          this.upgradeBlocked = true;
          this.recordVersionPolicy({minClientVersion: msg.error.minClient, latestClientVersion: msg.error.latestClient});
          this.log('client_upgrade_required', {
            currentVersion: CLIENT_VERSION,
            minClient: msg.error.minClient,
            latestClient: msg.error.latestClient,
            command: 'couriermcp update',
          });
        } else {
          this.log('ws_error', {code: msg.error?.code});
        }
      }
    };
    ws.onclose = event => {
      if (event?.code === 4002 || this.upgradeBlocked) {
        this.upgradeBlocked = true;
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        if (this.ws === ws) {
          this.wsReady = false;
          this.ws = null;
        }
        if (!this.stopped) this.scheduleLoop(UPGRADE_RECHECK_MS);
        return;
      }
      handleClose();
    };
    ws.onerror = () => {};
  }
}

// --- pairing helpers used by `couriermcp pair` ---

export async function createPairing({watcher, label = null, webUrl, now = Date.now()}) {
  const rid = await watcher.ensureRid();
  const config = await watcher.engine.getConfig();
  const creds = await newPhoneCredentials(rid);
  const expiresAt = now + PAIRING_TTL_MS;
  await watcher.post('/v1/relay/phones', {
    pcInstanceId: watcher.keys.pcInstanceId, op: 'add',
    phone: {phoneId: creds.phoneId, tokenHashB64u: creds.tokenHashB64u, label: label || null, claimBy: expiresAt},
  });
  await mutateKeyStore(watcher.dataDir, state => {
    state.phones = state.phones || {};
    state.phones[creds.phoneId] = {state: 'pairing', label, rootKeyB64u: creds.rootKeyB64u, pairingExpiresAt: expiresAt, createdAt: new Date(now).toISOString()};
  });
  await watcher.reloadKeys();
  const url = buildPairingUrl(webUrl || config.webUrl, {
    apiUrl: config.apiUrl, rid, kid: watcher.keys.kid, shopName: config.shopName, phoneId: creds.phoneId,
    phoneToken: creds.phoneToken, rootKeyB64u: creds.rootKeyB64u, expiresAt,
  });
  return {phoneId: creds.phoneId, expiresAt, url};
}

export async function revokePhones({watcher, phoneId = null}) {
  await watcher.post('/v1/relay/phones', {pcInstanceId: watcher.keys.pcInstanceId, op: phoneId ? 'revoke' : 'revoke_all', phone: phoneId ? {phoneId} : {}});
  await mutateKeyStore(watcher.dataDir, async state => {
    for (const [id, phone] of Object.entries(state.phones || {})) {
      if (!phoneId || id === phoneId) state.phones[id] = {...phone, state: 'revoked', rootKeyB64u: null, revokedAt: new Date().toISOString()};
    }
    await rotateStatusKey(state);
  });
  await watcher.reloadKeys();
}

export async function listPhones({watcher}) {
  const data = await watcher.post('/v1/relay/phones', {pcInstanceId: watcher.keys.pcInstanceId, op: 'list'});
  return data.phones;
}
