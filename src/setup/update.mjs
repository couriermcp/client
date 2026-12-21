import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {CLIENT_VERSION, loadConfig} from '../core/config-store.mjs';
import {withLocalLock} from '../core/locks.mjs';
import {defaultDataDir} from '../core/paths.mjs';
import {WorkerClient} from '../core/worker-client.mjs';

const execFileAsync = promisify(execFile);
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const EXACT_RELEASE_RE = /^\d+\.\d+\.\d+$/;

export function parseSemver(value) {
  const m = SEMVER_RE.exec(String(value || '').trim());
  if (!m) return null;
  return {major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || ''};
}

export function compareSemver(a, b) {
  const left = typeof a === 'string' ? parseSemver(a) : a;
  const right = typeof b === 'string' ? parseSemver(b) : b;
  if (!left || !right) return null;
  for (const k of ['major', 'minor', 'patch']) {
    if (left[k] !== right[k]) return left[k] < right[k] ? -1 : 1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre < right.pre ? -1 : 1;
}

export function evaluateUpdateState({currentVersion = CLIENT_VERSION, minClientVersion = null, latestClientVersion = null} = {}) {
  const minValid = parseSemver(minClientVersion) ? String(minClientVersion).trim() : null;
  const latestValid = parseSemver(latestClientVersion) ? String(latestClientVersion).trim() : null;
  const minCmp = minValid ? compareSemver(currentVersion, minValid) : 0;
  const latestCmp = latestValid ? compareSemver(currentVersion, latestValid) : 0;
  const minClientSatisfied = minCmp === null ? true : minCmp >= 0;
  const updateRequired = !minClientSatisfied;
  const updateAvailable = updateRequired || (latestCmp !== null && latestCmp < 0);
  return {
    currentVersion,
    minClientVersion: minValid,
    latestClientVersion: latestValid,
    minClientSatisfied,
    updateAvailable,
    updateRequired,
    command: 'couriermcp update',
  };
}

export async function checkForUpdate({dataDir = defaultDataDir(), config = null, fetchImpl = fetch} = {}) {
  const cfg = config || await loadConfig(dataDir);
  const wc = new WorkerClient({config: cfg, fetchImpl});
  const {data, minClient, latestClient} = await wc.health();
  return evaluateUpdateState({
    currentVersion: CLIENT_VERSION,
    minClientVersion: data?.min_client_version || minClient || null,
    latestClientVersion: data?.latest_client_version || latestClient || null,
  });
}

async function assertNoActiveWorkLocks(dataDir) {
  for (const name of ['state', 'batch', 'printer']) {
    try {
      await withLocalLock(dataDir, name, async () => {}, {waitMs: 0});
    } catch (err) {
      if (err?.code === 'lock_busy') {
        throw Object.assign(
          new Error(`Cannot update while a local ${name} operation is in progress. Wait for active bookings/prints to finish, then retry.`),
          {code: 'update_busy', lock: name},
        );
      }
      throw err;
    }
  }
}

export async function runClientUpdate({
  dataDir = defaultDataDir(),
  to = null,
  checkOnly = false,
  force = false,
  config = null,
  fetchImpl = fetch,
  execImpl = execFileAsync,
} = {}) {
  const state = await checkForUpdate({dataDir, config, fetchImpl});
  if (checkOnly) return state;

  const target = to ? String(to).trim() : state.latestClientVersion;
  if (!target || !EXACT_RELEASE_RE.test(target)) {
    throw Object.assign(new Error(`Invalid or unavailable target version: ${target || '(none)'}. Pass --to X.Y.Z.`), {code: 'validation_error'});
  }

  const cmp = compareSemver(target, state.currentVersion);
  if (cmp === 0 && !force) {
    return {...state, updated: false, targetVersion: target, note: `Already running @couriermcp/client@${state.currentVersion}.`};
  }
  if (cmp < 0 && !force) {
    throw Object.assign(
      new Error(`Refusing implicit downgrade from ${state.currentVersion} to ${target}. Pass --force to downgrade intentionally.`),
      {code: 'downgrade_refused', currentVersion: state.currentVersion, targetVersion: target},
    );
  }

  await assertNoActiveWorkLocks(dataDir);

  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  await execImpl(npmBin, ['install', '-g', `@couriermcp/client@${target}`], {timeout: 180000});

  let verifiedVersion = null;
  let pathWarning = null;
  try {
    const {stdout} = await execImpl('couriermcp', ['--version'], {timeout: 10000});
    verifiedVersion = stdout.trim().split('\n')[0];
    if (verifiedVersion !== target) {
      pathWarning = `Installed @couriermcp/client@${target}, but \`couriermcp --version\` on PATH still reports ${verifiedVersion}. Check which global npm prefix is first on your PATH.`;
    }
  } catch {
    pathWarning = `Installed @couriermcp/client@${target}, but could not verify \`couriermcp --version\` on PATH.`;
  }

  return {
    ...state,
    updated: true,
    previousVersion: state.currentVersion,
    targetVersion: target,
    verifiedVersion,
    ...(pathWarning ? {pathWarning} : {}),
    restartHint: 'If you run `couriermcp watch` or `couriermcp serve` (or a background service), restart it so the new version takes effect.',
  };
}
