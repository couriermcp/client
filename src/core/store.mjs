import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {chmod, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {atomicWriteJson} from './config-store.mjs';
import {withLocalLockRetry} from './locks.mjs';
import {runtimePaths} from './paths.mjs';

export const LIVE_JOB_STATES = Object.freeze([
  'submitting',
  'booking',
  'created',
  'created_waybill_pending',
  'awaiting_print',
  'book_uncertain',
  'cancel_unverified',
  'cancel_unresolved',
]);

function codeError(code, message = code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function hkDateKey(now = Date.now()) {
  const dt = new Date(now + 8 * 60 * 60 * 1000);
  return dt.toISOString().slice(0, 10);
}

export function jobKey(carrier, reference) {
  const clean = String(reference || '').trim();
  if (!clean) throw new Error('reference_required');
  return createHash('sha256').update(`${carrier}:${clean}`).digest('hex').slice(0, 24);
}

async function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return fallback;
    throw err;
  }
}

export async function getConfirmSecret(dataDir) {
  const file = join(runtimePaths(dataDir).root, 'confirm-secret');
  try {
    const text = (await readFile(file, 'utf8')).trim();
    if (text.length >= 32) return text;
    throw codeError('confirm_secret_invalid');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  await mkdir(dirname(file), {recursive: true, mode: 0o700});
  const secret = randomBytes(32).toString('hex');
  try {
    await writeFile(file, `${secret}\n`, {mode: 0o600, flag: 'wx'});
    await chmod(file, 0o600).catch(() => {});
    return secret;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const existing = (await readFile(file, 'utf8')).trim();
      if (existing.length < 32) throw codeError('confirm_secret_invalid');
      return existing;
    }
    throw err;
  }
}

export function previewDigest(payload) {
  return sha256Hex(canonicalJson(payload ?? null));
}

export function signPreviewMac(secret, kind, id, digest, expiresAt) {
  return createHmac('sha256', secret)
    .update(`${kind}|${id}|${digest}|${expiresAt}`)
    .digest('hex');
}

export function verifyPreviewMac(secret, kind, id, digest, expiresAt, mac) {
  if (typeof mac !== 'string' || !mac) return false;
  const expected = signPreviewMac(secret, kind, id, digest, expiresAt);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(mac, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isPendingPreview(record) {
  return record?.status === 'pending' || record?.status === 'previewed';
}

/**
 * Authoritative local safety store:
 * - HMAC-signed confirmation previews with durable state transitions & idempotent replay
 * - Permanent `book_uncertain` lock per carrier+reference
 * - Daily auto-commit counter (HK calendar day) when merchant enables `approvalMode: "auto"`
 */
export class LocalSafetyStore {
  constructor(dataDir) {
    this.paths = runtimePaths(dataDir);
  }

  async ensureDirs() {
    await mkdir(this.paths.previewsDir, {recursive: true, mode: 0o700});
    await mkdir(this.paths.jobsDir, {recursive: true, mode: 0o700});
  }

  async getConfirmSecret() {
    return getConfirmSecret(this.paths.root);
  }

  async verifyPreviewRecord(record) {
    if (!record || typeof record !== 'object') return null;
    // Backwards-compatible with pre-existing unsigned preview files on disk.
    if (record.mac === undefined && record.digest === undefined) return record;
    if (typeof record.mac !== 'string' || typeof record.digest !== 'string') {
      throw codeError('preview_tampered');
    }
    const secret = await this.getConfirmSecret();
    const recomputed = previewDigest(record.payload);
    if (recomputed !== record.digest || !verifyPreviewMac(secret, record.kind, record.id, record.digest, record.expiresAt, record.mac)) {
      throw codeError('preview_tampered');
    }
    return record;
  }

  async createPreview(kind, payload, {ttlMs = 15 * 60 * 1000, source = 'api', now = Date.now()} = {}) {
    await this.ensureDirs();
    const secret = await this.getConfirmSecret();
    const id = `${kind}_${randomBytes(12).toString('hex')}`;
    const createdAt = now;
    const expiresAt = now + ttlMs;
    const digest = previewDigest(payload);
    const mac = signPreviewMac(secret, kind, id, digest, expiresAt);
    const record = {
      id,
      kind,
      source,
      status: 'pending',
      state: 'previewed',
      createdAt,
      expiresAt,
      payload,
      digest,
      mac,
      commitResult: null,
    };
    await atomicWriteJson(join(this.paths.previewsDir, `${id}.json`), record, 0o600);
    return record;
  }

  async getPreview(id) {
    if (!id || !/^[a-z0-9_]+$/i.test(id)) return null;
    const record = await readJsonSafe(join(this.paths.previewsDir, `${id}.json`), null);
    if (!record) return null;
    return this.verifyPreviewRecord(record);
  }

  /**
   * Non-destructive state-machine claim for draft / cancel previews:
   * - Drafts:  previewed -> preparing -> submitting -> committed (or book_uncertain / failed_before_send)
   * - Cancels: previewed -> committing -> committed | cancel_unverified
   * Retrying an already-committed preview replays `commitResult` idempotently.
   */
  async beginPreview(id, expectedKind, {now = Date.now()} = {}) {
    if (!id || !/^[a-z0-9_]+$/i.test(id)) throw codeError('preview_not_found');
    const file = join(this.paths.previewsDir, `${id}.json`);
    const raw = await readJsonSafe(file, null);
    if (!raw) throw codeError('preview_not_found');
    const record = await this.verifyPreviewRecord(raw);
    if (record.kind !== expectedKind) throw codeError('preview_not_found');

    if (record.status === 'committed' && record.commitResult != null) {
      return {replayed: true, inFlight: false, record, commitResult: record.commitResult};
    }
    if (expectedKind === 'draft' && ['preparing', 'submitting', 'book_uncertain'].includes(record.status)) {
      return {replayed: false, inFlight: true, record};
    }
    if (expectedKind === 'cancel' && ['committing', 'cancel_unverified'].includes(record.status)) {
      return {replayed: false, inFlight: true, record};
    }
    if (!isPendingPreview(record)) {
      throw codeError('preview_already_used');
    }
    if (now > record.expiresAt) {
      record.status = 'expired';
      record.state = 'expired';
      await atomicWriteJson(file, record, 0o600);
      throw codeError('preview_expired');
    }

    const nextState = expectedKind === 'cancel' ? 'committing' : 'preparing';
    record.status = nextState;
    record.state = nextState;
    record.startedAt = now;
    await atomicWriteJson(file, record, 0o600);
    return {replayed: false, inFlight: false, record};
  }

  async transitionPreview(id, nextState, patch = {}) {
    if (!id || !/^[a-z0-9_]+$/i.test(id)) return null;
    const file = join(this.paths.previewsDir, `${id}.json`);
    const raw = await readJsonSafe(file, null);
    if (!raw) return null;
    const record = await this.verifyPreviewRecord(raw);
    Object.assign(record, patch, {
      status: nextState,
      state: nextState,
      updatedAt: new Date().toISOString(),
    });
    await atomicWriteJson(file, record, 0o600);
    return record;
  }

  async completePreview(id, finalState, commitResult = null, patch = {}) {
    if (!id || !/^[a-z0-9_]+$/i.test(id)) return null;
    const file = join(this.paths.previewsDir, `${id}.json`);
    const raw = await readJsonSafe(file, null);
    if (!raw) return null;
    const record = await this.verifyPreviewRecord(raw);
    Object.assign(record, patch, {
      status: finalState,
      state: finalState,
      ...(commitResult !== null ? {commitResult} : {}),
      completedAt: Date.now(),
      updatedAt: new Date().toISOString(),
    });
    await atomicWriteJson(file, record, 0o600);
    return record;
  }

  /**
   * Legacy single-use preview consumption helper (retained for compatibility).
   */
  async consumePreview(id, expectedKind, {now = Date.now()} = {}) {
    if (!id || !/^[a-z0-9_]+$/i.test(id)) throw codeError('preview_not_found');
    const file = join(this.paths.previewsDir, `${id}.json`);
    const raw = await readJsonSafe(file, null);
    if (!raw) throw codeError('preview_not_found');
    const record = await this.verifyPreviewRecord(raw);
    if (record.kind !== expectedKind) throw codeError('preview_not_found');
    if (!isPendingPreview(record)) throw codeError('preview_already_used');
    if (now > record.expiresAt) {
      record.status = 'expired';
      record.state = 'expired';
      await atomicWriteJson(file, record, 0o600);
      throw codeError('preview_expired');
    }
    record.status = 'consumed';
    record.state = 'consumed';
    record.consumedAt = now;
    await atomicWriteJson(file, record, 0o600);
    return record;
  }

  async getJob(carrier, reference) {
    const key = jobKey(carrier, reference);
    return readJsonSafe(join(this.paths.jobsDir, `${key}.json`), null);
  }

  async getJobByKey(key) {
    const clean = String(key || '').trim();
    if (!clean || !/^[a-z0-9_-]{1,80}$/i.test(clean)) return null;
    return readJsonSafe(join(this.paths.jobsDir, `${clean}.json`), null);
  }

  async assertNotDuplicateOrUncertain(carrier, reference) {
    if (!reference) return null;
    const existing = await this.getJob(carrier, reference);
    if (!existing) return null;
    if (existing.state === 'book_uncertain') {
      throw codeError('book_uncertain_locked', `book_uncertain_locked:${carrier}:${reference}`, {job: existing});
    }
    if (LIVE_JOB_STATES.includes(existing.state)) {
      throw codeError('duplicate_live_job', `duplicate_live_job:${carrier}:${reference}:${existing.state}`, {job: existing});
    }
    return existing;
  }

  counterFile(counter) {
    if (counter === 'phone_approve') return this.paths.phoneApproveCounterFile;
    if (counter === 'remote_mcp') return this.paths.remoteCounterFile;
    return this.paths.autoCounterFile;
  }

  async findJobByWaybill(waybillNo) {
    if (!waybillNo) return null;
    let names = [];
    try {
      names = await readdir(this.paths.jobsDir);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const job = await readJsonSafe(join(this.paths.jobsDir, name), null);
      if (job?.waybillNo === waybillNo) return job;
    }
    return null;
  }

  async findJobByAppointment(appointmentNo) {
    if (!appointmentNo) return null;
    let names = [];
    try {
      names = await readdir(this.paths.jobsDir);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const job = await readJsonSafe(join(this.paths.jobsDir, name), null);
      if (job?.appointmentNo === appointmentNo) return job;
    }
    return null;
  }

  // Counter read-modify-writes are serialized so a cumulative batch check is atomic.
  withCounterLock(counter, fn) {
    return withLocalLockRetry(this.paths.root, `counter-${counter}`, fn, {attempts: 30, delayMs: 50});
  }

  // Gives back recorded commits that provably never reached the carrier.
  async releaseAutoCommit({estimatedHkd = 0, parcels = 1, now = Date.now(), counter = 'auto'}) {
    return this.withCounterLock(counter, () => this._release({estimatedHkd, parcels, now, counter}));
  }

  async _release({estimatedHkd, parcels, now, counter}) {
    const counterFile = this.counterFile(counter);
    const current = await readJsonSafe(counterFile, null);
    if (!current || current.day !== hkDateKey(now)) return null;
    const updated = {
      ...current,
      parcels: Math.max(0, current.parcels - parcels),
      hkd: Math.max(0, Number((current.hkd - Number(estimatedHkd || 0)).toFixed(2))),
      updatedAt: new Date(now).toISOString(),
    };
    await atomicWriteJson(counterFile, updated, 0o600);
    return updated;
  }

  async readCounter(counter = 'auto', now = Date.now()) {
    const counterFile = this.counterFile(counter);
    const day = hkDateKey(now);
    const current = await readJsonSafe(counterFile, null);
    return current?.day === day ? {day, parcels: current.parcels, hkd: current.hkd} : {day, parcels: 0, hkd: 0};
  }

  async saveJob(carrier, reference, patch) {
    await this.ensureDirs();
    const key = jobKey(carrier, reference);
    const file = join(this.paths.jobsDir, `${key}.json`);
    const prev = (await readJsonSafe(file, {})) || {};
    const next = {
      ...prev,
      jobKey: key,
      carrier,
      reference,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await atomicWriteJson(file, next, 0o600);
    return next;
  }

  /**
   * Crash recovery:
   * - Jobs left in `submitting`/`booking` -> `book_uncertain`
   * - Draft previews stuck in `preparing`/`submitting` -> `book_uncertain`
   * - Cancel previews stuck in `committing` -> `cancel_unverified`
   * Callers must hold the `state` lock.
   */
  async recoverInterruptedJobs() {
    await this.ensureDirs();
    const recoveredJobs = [];
    const recoveredPreviews = [];

    for (const name of await readdir(this.paths.jobsDir)) {
      if (!name.endsWith('.json')) continue;
      const job = await readJsonSafe(join(this.paths.jobsDir, name), null);
      if (job && (job.state === 'submitting' || job.state === 'booking')) {
        recoveredJobs.push(await this.saveJob(job.carrier, job.reference, {state: 'book_uncertain', error: 'interrupted_before_result'}));
      }
    }

    for (const name of await readdir(this.paths.previewsDir)) {
      if (!name.endsWith('.json')) continue;
      const file = join(this.paths.previewsDir, name);
      const record = await readJsonSafe(file, null);
      if (!record) continue;
      if (record.kind === 'draft' && (record.status === 'preparing' || record.status === 'submitting')) {
        record.status = 'book_uncertain';
        record.state = 'book_uncertain';
        record.error = 'interrupted_before_result';
        record.recoveredAt = new Date().toISOString();
        await atomicWriteJson(file, record, 0o600);
        recoveredPreviews.push(record);
      } else if (record.kind === 'cancel' && record.status === 'committing') {
        record.status = 'cancel_unverified';
        record.state = 'cancel_unverified';
        record.error = 'interrupted_before_result';
        record.recoveredAt = new Date().toISOString();
        await atomicWriteJson(file, record, 0o600);
        recoveredPreviews.push(record);
      }
    }

    const recovered = [...recoveredJobs, ...recoveredPreviews];
    Object.defineProperties(recovered, {
      jobs: {value: recoveredJobs},
      previews: {value: recoveredPreviews},
    });
    return recovered;
  }

  /** Records `parcels` bookings worth `estimatedHkd` in one step, or none if the cap would be exceeded. */
  async checkAndRecordAutoCommit({estimatedHkd = 0, parcels = 1, autoLimits, now = Date.now(), counter = 'auto'}) {
    return this.withCounterLock(counter, () => this._record({estimatedHkd, parcels, autoLimits, now, counter}));
  }

  async _record({estimatedHkd, parcels, autoLimits, now, counter}) {
    const day = hkDateKey(now);
    const counterFile = this.counterFile(counter);
    const current = (await readJsonSafe(counterFile, null)) || {day, parcels: 0, hkd: 0};
    const state = current.day === day ? current : {day, parcels: 0, hkd: 0};
    const nextParcels = state.parcels + parcels;
    const nextHkd = Number((state.hkd + Number(estimatedHkd || 0)).toFixed(2));
    if (nextParcels > autoLimits.maxDailyParcels) {
      throw codeError('auto_limit_exceeded', `auto_limit_exceeded_parcels:${nextParcels}>${autoLimits.maxDailyParcels}`);
    }
    if (nextHkd > autoLimits.maxDailyHkd) {
      throw codeError('auto_limit_exceeded', `auto_limit_exceeded_hkd:${nextHkd}>${autoLimits.maxDailyHkd}`);
    }
    const updated = {day, parcels: nextParcels, hkd: nextHkd, updatedAt: new Date(now).toISOString()};
    await atomicWriteJson(counterFile, updated, 0o600);
    return updated;
  }
}

export async function recoverInterruptedJobs(dataDir) {
  return new LocalSafetyStore(dataDir).recoverInterruptedJobs();
}
