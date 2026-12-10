import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {chmod, mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {atomicWriteJson} from './config-store.mjs';
import {withLocalLockRetry} from './locks.mjs';
import {runtimePaths} from './paths.mjs';

export const BATCH_REVIEW_TTL_MS = 15 * 60 * 1000;
export const PRINT_MODES = Object.freeze(['none', 'preview', 'paper']);
export const MAX_BATCH_ITEMS = 50;
// Anything else (preparing, submitting, booked, book_uncertain) is a safety record and stays.
export const REMOVABLE_STATES = Object.freeze(['queued', 'failed_before_send', 'book_rejected']);
export const LOCAL_SCOPE = 'local';

const REVIEW_PREFIX = 'br1';
const REVIEW_FIELDS = ['kind', 'scope', 'queueHash', 'printMode', 'itemCount', 'totalHkd', 'createdAt', 'expiresAt', 'nonce'];
const LEDGER_TTL_MS = 7 * 86400000;

export const codeError = (code, extra = {}) => Object.assign(new Error(code), {code, ...extra});

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const sha256Hex = text => createHash('sha256').update(text).digest('hex');

export const scopeOf = agentId => (agentId ? `agent:${agentId}` : LOCAL_SCOPE);

export function maskName(name) {
  const text = String(name || '').trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length <= 1 ? '*' : `${chars[0]}${'*'.repeat(Math.min(chars.length - 1, 4))}`;
}

/** The local operator sees every item; a remote connection only the items it added. */
export function visibleItems(items, scope) {
  return scope === LOCAL_SCOPE ? items : items.filter(item => item.scope === scope);
}

/** Binds a review to exactly these queued items, in this order, with these quotes. */
export function queueHash(items) {
  return sha256Hex(canonical(items.map(item => ({
    itemId: item.itemId, carrier: item.carrier, shipmentSha256: item.shipmentSha256,
    quoteHkd: item.quoteHkd ?? null, packingSha256: item.packingSha256,
  }))));
}

async function hmacKey(file) {
  try {
    const key = Buffer.from((await readFile(file, 'utf8')).trim(), 'base64');
    if (key.length === 32) return key;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  await mkdir(dirname(file), {recursive: true, mode: 0o700});
  const key = randomBytes(32);
  try {
    await writeFile(file, key.toString('base64'), {mode: 0o600, flag: 'wx'});
  } catch (err) {
    if (err?.code === 'EEXIST') return hmacKey(file);
    throw err;
  }
  await chmod(file, 0o600).catch(() => {});
  return key;
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return fallback;
    throw err;
  }
}

/**
 * Persistent batch queue at ~/.couriermcp/batch-queue.json (0600). Every
 * mutation runs under the `state` lock. Reviews are HMAC-signed, 15-minute,
 * single-use batchReviewIds bound to the live queue hash.
 */
export class BatchStore {
  constructor(dataDir, {now = () => Date.now()} = {}) {
    this.dataDir = dataDir;
    this.paths = runtimePaths(dataDir);
    this.now = now;
  }

  async load() {
    const queue = await readJson(this.paths.batchQueueFile, null);
    if (!queue) return {version: 1, revision: 0, items: []};
    if (!Array.isArray(queue.items)) throw codeError('batch_queue_invalid');
    return {version: 1, revision: Number(queue.revision) || 0, items: queue.items};
  }

  async mutate(fn) {
    return withLocalLockRetry(this.dataDir, 'state', async () => {
      const queue = await this.load();
      const result = await fn(queue);
      queue.revision += 1;
      await atomicWriteJson(this.paths.batchQueueFile, queue, 0o600);
      return result;
    }, {attempts: 50, delayMs: 50});
  }

  async add(item) {
    return this.mutate(queue => {
      if (queue.items.filter(row => row.state === 'queued').length >= MAX_BATCH_ITEMS) throw codeError('batch_queue_full', {max: MAX_BATCH_ITEMS});
      queue.items.push(item);
      return {revision: queue.revision + 1, queuedCount: queue.items.filter(row => row.state === 'queued').length};
    });
  }

  async remove({itemId = null, clearRemovable = false} = {}, {scope = LOCAL_SCOPE} = {}) {
    if (!clearRemovable && typeof itemId !== 'string') throw codeError('validation_error', {reason: 'itemId_or_clearRemovable'});
    return this.mutate(queue => {
      const removed = [];
      const kept = [];
      let found = clearRemovable;
      for (const item of queue.items) {
        const mine = scope === LOCAL_SCOPE || item.scope === scope;
        const match = mine && (clearRemovable ? REMOVABLE_STATES.includes(item.state) : item.itemId === itemId);
        if (!clearRemovable && mine && item.itemId === itemId) found = true;
        if (match && !REMOVABLE_STATES.includes(item.state)) throw codeError('batch_item_protected', {itemId: item.itemId, state: item.state});
        if (match) removed.push(item.itemId);
        else kept.push(item);
      }
      if (!found) throw codeError('batch_item_not_found');
      queue.items = kept;
      return {removed, remaining: kept.length};
    });
  }

  async patchItem(itemId, patch) {
    return this.mutate(queue => {
      const item = queue.items.find(row => row.itemId === itemId);
      if (item) Object.assign(item, patch, {updatedAt: new Date(this.now()).toISOString()});
      return item || null;
    });
  }

  /** Moves a queued item to `preparing`; false if it was removed or already taken. */
  async claim(itemId) {
    return this.mutate(queue => {
      const item = queue.items.find(row => row.itemId === itemId);
      if (!item || item.state !== 'queued') return false;
      item.state = 'preparing';
      return true;
    });
  }

  // --- batchReviewId ---

  async issueReview({scope, queueHash: hash, printMode, itemCount, totalHkd}, {ttlMs = BATCH_REVIEW_TTL_MS} = {}) {
    if (!PRINT_MODES.includes(printMode)) throw codeError('print_mode_invalid');
    const createdAt = this.now();
    const payload = {kind: 'batch', scope, queueHash: hash, printMode, itemCount, totalHkd, createdAt, expiresAt: createdAt + ttlMs, nonce: randomBytes(12).toString('base64url')};
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const mac = createHmac('sha256', await hmacKey(this.paths.batchReviewKeyFile)).update(`${REVIEW_PREFIX}.${body}`).digest('base64url');
    return {batchReviewId: `${REVIEW_PREFIX}.${body}.${mac}`, payload};
  }

  async verifyReview(batchReviewId) {
    const parts = typeof batchReviewId === 'string' ? batchReviewId.split('.') : [];
    if (parts.length !== 3 || parts[0] !== REVIEW_PREFIX) throw codeError('batch_review_invalid');
    const expected = createHmac('sha256', await hmacKey(this.paths.batchReviewKeyFile)).update(`${parts[0]}.${parts[1]}`).digest();
    const given = Buffer.from(parts[2], 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw codeError('batch_review_tampered');
    let payload;
    try {
      payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      throw codeError('batch_review_invalid');
    }
    if (payload?.kind !== 'batch' || REVIEW_FIELDS.some(field => !(field in payload))) throw codeError('batch_review_invalid');
    return payload;
  }

  async readLedger() {
    const ledger = await readJson(this.paths.batchReviewLedgerFile, null);
    return {used: ledger?.used || {}};
  }

  async ledgerEntry(nonce) {
    return (await this.readLedger()).used[nonce] || null;
  }

  async updateLedger(fn) {
    return withLocalLockRetry(this.dataDir, 'batch-reviews', async () => {
      const ledger = await this.readLedger();
      const cutoff = this.now() - LEDGER_TTL_MS;
      for (const [nonce, entry] of Object.entries(ledger.used)) if ((entry.at || 0) < cutoff) delete ledger.used[nonce];
      const result = await fn(ledger);
      await atomicWriteJson(this.paths.batchReviewLedgerFile, ledger, 0o600);
      return result;
    });
  }

  /** Single use: the first claim wins, a second one sees batch_review_used. */
  async consumeReview(payload) {
    return this.updateLedger(ledger => {
      if (ledger.used[payload.nonce]) throw codeError('batch_review_used');
      ledger.used[payload.nonce] = {state: 'committing', at: this.now(), scope: payload.scope};
    });
  }

  async finishReview(payload, result) {
    return this.updateLedger(ledger => {
      ledger.used[payload.nonce] = {state: 'committed', at: this.now(), scope: payload.scope, result};
    });
  }
}
