import {readFile, readdir, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {atomicWriteJson} from './config-store.mjs';
import {BatchStore} from './batch-store.mjs';
import {withLocalLock} from './locks.mjs';
import {runtimePaths} from './paths.mjs';
import {LABEL_CACHE_TTL_MS, purgeLabelCache} from '../print/pipeline.mjs';
import {PRINT_PREVIEW_TTL_MS} from '../print/paper-guard.mjs';

export const DEFAULT_RETENTION_DAYS = 30;
const TERMINAL_PREVIEW_STATES = new Set(['committed', 'expired', 'failed_before_send', 'book_rejected', 'consumed']);
const PROTECTED_PREVIEW_STATES = new Set(['preparing', 'submitting', 'book_uncertain', 'committing', 'cancel_unverified']);
const TERMINAL_INBOX_STATES = new Set(['booked', 'printed', 'cancelled', 'rejected', 'failed_safe']);
const TERMINAL_BATCH_STATES = new Set(['booked', 'failed_before_send', 'book_rejected']);

async function readJsonQuiet(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function listDirSafe(dir, options = {}) {
  try {
    return await readdir(dir, options);
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

function recordTimestampMs(record, fallbackMs = 0) {
  for (const candidate of [record?.completedAt, record?.updatedAt, record?.createdAt, record?.addedAt]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === 'string') {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return fallbackMs;
}

/**
 * Local customer PII retention and cleanup on the shop PC:
 * - Purges expired pending drafts and terminal previews older than `days` (never touches in-flight or uncertain locks).
 * - Redacts encrypted envelopes from finished inbox orders older than `days` (keeping linkId/waybillNo/state).
 * - Redacts recipient PII from finished batch-queue items older than `days`.
 * - Purges expired 24h print-previews and keeps label-cache strictly on its 7-day TTL.
 * - Never touches `jobs/` (duplicate & `book_uncertain` safety locks) or `sessions/`.
 */
export async function purgeLocalPii(dataDir, {days = DEFAULT_RETENTION_DAYS, dryRun = false, now = Date.now()} = {}) {
  const retentionDays = Math.max(1, Math.min(365, Math.floor(Number(days) || DEFAULT_RETENTION_DAYS)));
  const cutoff = now - retentionDays * 86400000;
  const paths = runtimePaths(dataDir);
  const summary = {
    retentionDays,
    dryRun: Boolean(dryRun),
    previews: {total: 0, eligible: 0, purged: 0, protected: 0},
    inbox: {total: 0, eligible: 0, redacted: 0, protected: 0},
    batch: {total: 0, eligible: 0, redacted: 0, protected: 0},
    printPreviews: {eligible: 0, purged: 0},
    labelCache: {purged: 0, ttlDays: Math.round(LABEL_CACHE_TTL_MS / 86400000)},
    jobsPreserved: (await listDirSafe(paths.jobsDir)).filter(n => n.endsWith('.json')).length,
  };

  // 1. Previews
  for (const name of (await listDirSafe(paths.previewsDir)).filter(n => n.endsWith('.json'))) {
    summary.previews.total += 1;
    const file = join(paths.previewsDir, name);
    const rec = await readJsonQuiet(file);
    if (!rec) continue;
    const state = rec.status || rec.state || '';
    if (PROTECTED_PREVIEW_STATES.has(state)) {
      summary.previews.protected += 1;
      continue;
    }
    let mtime = 0;
    try { mtime = (await stat(file)).mtimeMs; } catch { continue; }
    const ts = recordTimestampMs(rec, mtime);
    const expiredPending = (state === 'pending' || state === 'previewed') && Number.isFinite(rec.expiresAt) && now > rec.expiresAt && rec.expiresAt < cutoff;
    const oldTerminal = TERMINAL_PREVIEW_STATES.has(state) && ts < cutoff;
    if (expiredPending || oldTerminal) {
      summary.previews.eligible += 1;
      if (!dryRun) {
        await rm(file, {force: true}).catch(() => {});
        summary.previews.purged += 1;
      }
    }
  }

  // 2. Inbox (redact customer envelope on finished orders older than retentionDays)
  for (const name of (await listDirSafe(paths.inboxDir)).filter(n => n.endsWith('.json'))) {
    summary.inbox.total += 1;
    const file = join(paths.inboxDir, name);
    const job = await readJsonQuiet(file);
    if (!job) continue;
    if (!TERMINAL_INBOX_STATES.has(job.state)) {
      summary.inbox.protected += 1;
      continue;
    }
    if (!job.envelope) continue;
    let mtime = 0;
    try { mtime = (await stat(file)).mtimeMs; } catch { continue; }
    const ts = recordTimestampMs(job, mtime);
    if (ts < cutoff) {
      summary.inbox.eligible += 1;
      if (!dryRun) {
        job.envelope = null;
        job.redactedAt = new Date(now).toISOString();
        await atomicWriteJson(file, job, 0o600);
        summary.inbox.redacted += 1;
      }
    }
  }

  // 3. Batch queue (strip recipient details on old terminal items; skip if state lock is busy)
  const batchStore = new BatchStore(dataDir, {now: () => now});
  const inspectBatch = async () => {
    const queue = await batchStore.load();
    summary.batch.total = queue.items.length;
    let changed = false;
    for (const item of queue.items) {
      if (!TERMINAL_BATCH_STATES.has(item.state)) {
        summary.batch.protected += 1;
        continue;
      }
      const hasPii = Boolean(item.shipment?.recipient || item.recipient?.name);
      if (!hasPii || item.redactedAt) continue;
      const ts = recordTimestampMs(item, 0);
      if (ts > 0 && ts < cutoff) {
        summary.batch.eligible += 1;
        if (!dryRun) {
          if (item.shipment) {
            item.shipment = {...item.shipment, recipient: null, sender: null, remark: null};
          }
          item.recipient = {name: null, district: item.recipient?.district || null};
          item.redactedAt = new Date(now).toISOString();
          changed = true;
          summary.batch.redacted += 1;
        }
      }
    }
    if (changed && !dryRun) {
      queue.revision += 1;
      await atomicWriteJson(paths.batchQueueFile, queue, 0o600);
    }
  };
  if (dryRun) {
    await inspectBatch();
  } else {
    try {
      await withLocalLock(dataDir, 'state', inspectBatch);
    } catch (err) {
      if (err?.code !== 'lock_busy') throw err;
    }
  }

  // 4. Print previews (24h TTL)
  const printPreviewsBase = join(paths.root, 'print-previews');
  for (const entry of await listDirSafe(printPreviewsBase, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue;
    const dir = join(printPreviewsBase, entry.name);
    try {
      if (now - (await stat(dir)).mtimeMs > PRINT_PREVIEW_TTL_MS) {
        summary.printPreviews.eligible += 1;
        if (!dryRun) {
          await rm(dir, {recursive: true, force: true});
          summary.printPreviews.purged += 1;
        }
      }
    } catch { /* raced */ }
  }

  // 5. Label cache keeps its existing 7-day TTL (never extended to 30 days).
  if (!dryRun) {
    summary.labelCache.purged = await purgeLabelCache(paths.labelCacheDir, {now, ttlMs: LABEL_CACHE_TTL_MS});
  }

  return summary;
}

export function inspectLocalRetention(dataDir, options = {}) {
  return purgeLocalPii(dataDir, {...options, dryRun: true});
}
