import {randomUUID} from 'node:crypto';
import {chmodSync, renameSync, writeFileSync} from 'node:fs';
import {mkdir, readFile, rename, rm, stat, utimes, writeFile} from 'node:fs/promises';
import {hostname} from 'node:os';
import {join} from 'node:path';
import {runtimePaths} from './paths.mjs';

const DEFAULT_STALE_MS = 10 * 60 * 1000;
const DEFAULT_GRACE_MS = 5000;
const LONG_WAIT_LOCKS = new Set(['chrome', 'printer', 'cups']);

const inProcessQueues = new Map();

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function defaultWaitMsFor(name) {
  if (LONG_WAIT_LOCKS.has(name) || String(name).startsWith('chrome-')) return 30000;
  return 5000;
}

function writeOwnerAtomicSync(lockDir, owner) {
  const tmp = join(lockDir, `owner.${owner.token}.tmp`);
  const target = join(lockDir, 'owner.json');
  writeFileSync(tmp, `${JSON.stringify(owner)}\n`, {encoding: 'utf8', mode: 0o600});
  try { chmodSync(tmp, 0o600); } catch { /* ignore on platforms without POSIX chmod */ }
  renameSync(tmp, target);
}

async function readOwner(lockDir) {
  try {
    const raw = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8'));
    if (raw && typeof raw === 'object') return raw;
  } catch { /* missing or corrupt */ }
  return null;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeLockError(code, name, owner = null) {
  const err = new Error(`${code}:${name}`);
  err.code = code;
  err.lock = name;
  if (owner !== undefined) err.owner = owner;
  return err;
}

async function isLockStale(lockDir, owner, staleMs, nowMs) {
  try {
    const info = await stat(lockDir);
    if (nowMs - info.mtimeMs > staleMs) return true;
  } catch {
    return true;
  }
  if (owner?.acquiredAt && !owner?.refreshed) {
    const acquiredMs = Date.parse(owner.acquiredAt);
    if (Number.isFinite(acquiredMs) && nowMs - acquiredMs > staleMs) return true;
  }
  return false;
}

async function acquireProcessLock(dataDir, name, {
  staleMs = DEFAULT_STALE_MS,
  waitMs = defaultWaitMsFor(name),
  graceMs = DEFAULT_GRACE_MS,
  host = hostname(),
  pid = process.pid,
  isAlive = defaultPidAlive,
  now = () => Date.now(),
} = {}) {
  const {locksDir} = runtimePaths(dataDir);
  await mkdir(locksDir, {recursive: true, mode: 0o700});
  const lockDir = join(locksDir, `${name}.lock`);
  const token = randomUUID();
  const effectiveWaitMs = Math.max(0, Number(waitMs) || 0);
  const deadline = now() + effectiveWaitMs;

  for (;;) {
    try {
      await mkdir(lockDir, {mode: 0o700});
      const acquiredAt = new Date(now()).toISOString();
      writeOwnerAtomicSync(lockDir, {pid, host, token, acquiredAt});
      return async function release() {
        const current = await readOwner(lockDir);
        if (current && current.token === token) {
          await rm(lockDir, {recursive: true, force: true}).catch(() => {});
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const nowMs = now();
      const owner = await readOwner(lockDir);
      if (owner) {
        const stale = await isLockStale(lockDir, owner, staleMs, nowMs);
        if (owner.host && owner.host !== host && !stale) {
          throw makeLockError('lock_held_by_foreign_host', name, owner);
        }
        const deadLocal = (!owner.host || owner.host === host) && Number.isInteger(owner.pid) && !isAlive(owner.pid);
        if (deadLocal || stale) {
          const staleDir = `${lockDir}.stale.${token}`;
          try {
            await rename(lockDir, staleDir);
            const movedOwner = await readOwner(staleDir);
            const safeToRemove = !movedOwner
              || stale
              || ((!movedOwner.host || movedOwner.host === host) && Number.isInteger(movedOwner.pid) && !isAlive(movedOwner.pid));
            if (safeToRemove) {
              await rm(staleDir, {recursive: true, force: true}).catch(() => {});
            }
          } catch { /* another contender reclaimed or released first */ }
          continue;
        }
      } else {
        // Guard the short window between mkdir(lockDir) and atomic owner.json rename.
        try {
          const info = await stat(lockDir);
          if (nowMs - info.mtimeMs >= graceMs) {
            const staleDir = `${lockDir}.stale.${token}`;
            await rename(lockDir, staleDir).catch(() => {});
            await rm(staleDir, {recursive: true, force: true}).catch(() => {});
            continue;
          }
        } catch {
          continue;
        }
      }

      if (effectiveWaitMs === 0 || now() >= deadline) {
        throw makeLockError('lock_busy', name, owner);
      }
      await sleep(Math.min(50, Math.max(10, deadline - now())));
    }
  }
}

/**
 * Atomic coarse-grained cross-process + in-process FIFO directory lock
 * (`state`, `chrome`, `printer`, `cups`, `batch`, etc.).
 * Uses atomic `mkdir`, atomic `owner.json` (`{pid, host, token, acquiredAt}`),
 * token-checked release, dead-PID reclamation, and foreign-host protection.
 */
export async function withLocalLock(dataDir, name, fn, options = {}) {
  if (typeof name !== 'string' || !name || !/^[a-zA-Z0-9._-]+$/.test(name)) {
    throw makeLockError('invalid_lock_name', String(name));
  }
  const {locksDir} = runtimePaths(dataDir);
  const lockDir = join(locksDir, `${name}.lock`);
  const queueKey = lockDir;

  // When waitMs === 0, fail immediately if another in-process caller already holds this lock.
  if (options.waitMs === 0 && inProcessQueues.has(queueKey)) {
    const owner = await readOwner(lockDir);
    throw makeLockError('lock_busy', name, owner);
  }

  const prev = inProcessQueues.get(queueKey) || Promise.resolve();
  let releaseQueue;
  const current = new Promise(resolve => { releaseQueue = resolve; });
  const tail = prev.then(() => current);
  inProcessQueues.set(queueKey, tail);

  await prev;
  try {
    const releaseFs = await acquireProcessLock(dataDir, name, options);
    try {
      return await fn();
    } finally {
      await releaseFs();
    }
  } finally {
    releaseQueue();
    if (inProcessQueues.get(queueKey) === tail) inProcessQueues.delete(queueKey);
  }
}

/**
 * Retries `withLocalLock` on `lock_busy` with a short linear backoff.
 */
export async function withLocalLockRetry(dataDir, name, fn, {attempts = 10, delayMs = 100, ...options} = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withLocalLock(dataDir, name, fn, options);
    } catch (err) {
      if (err?.code !== 'lock_busy' || attempt >= attempts) throw err;
      await sleep(delayMs * attempt);
    }
  }
}

/**
 * Long-lived lock for a background process (e.g. `couriermcp watch`).
 * The holder touches the lock every `refreshMs`; a lock whose mtime is older than
 * `staleMs` belongs to a crashed process and may be taken over.
 */
export async function acquireRefreshedLock(dataDir, name, {staleMs = 90 * 1000, refreshMs = 20 * 1000, owner = {}} = {}) {
  const {locksDir} = runtimePaths(dataDir);
  await mkdir(locksDir, {recursive: true, mode: 0o700});
  const lockDir = join(locksDir, `${name}.lock`);
  const metaFile = join(lockDir, 'owner.json');
  const token = randomUUID();
  try {
    await mkdir(lockDir, {mode: 0o700});
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    let fresh = false;
    try {
      fresh = Date.now() - (await stat(lockDir)).mtimeMs <= staleMs;
    } catch {
      fresh = false;
    }
    if (fresh) {
      const current = await readOwner(lockDir);
      throw makeLockError('lock_busy', name, current);
    }
    await rm(lockDir, {recursive: true, force: true});
    await mkdir(lockDir, {mode: 0o700});
  }
  await writeFile(metaFile, JSON.stringify({pid: process.pid, host: hostname(), token, refreshed: true, acquiredAt: new Date().toISOString(), at: new Date().toISOString(), ...owner}), {mode: 0o600});
  let released = false;
  const timer = setInterval(() => {
    const t = new Date();
    utimes(lockDir, t, t).catch(() => {});
  }, refreshMs);
  timer.unref?.();
  return {
    lockDir,
    async release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      const current = await readOwner(lockDir);
      if (!current || !current.token || current.token === token) {
        await rm(lockDir, {recursive: true, force: true}).catch(() => {});
      }
    },
  };
}
