import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {delimiter, join} from 'node:path';
import {promisify} from 'node:util';
import {chromeBinary} from '../browser/cdp.mjs';
import {resolvePython} from '../print/python.mjs';
import {isWslEnvironment} from '../print/spooler.mjs';

const execFileAsync = promisify(execFile);
// brew must not refresh or upgrade anything already installed while adding a missing tool.
const BREW_ENV = {HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_UPGRADE: '1', HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1', HOMEBREW_NO_ENV_HINTS: '1'};
const BREW_PATHS = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'];

/** runner(cmd, args, {timeout, env}) -> {ok, stdout, stderr}; never throws. Injectable for tests. */
export async function defaultRunner(cmd, args, {timeout = 10000, env = null} = {}) {
  try {
    const {stdout, stderr} = await execFileAsync(cmd, args, {timeout, maxBuffer: 4 * 1024 * 1024, ...(env ? {env: {...process.env, ...env}} : {})});
    return {ok: true, stdout: String(stdout || ''), stderr: String(stderr || '')};
  } catch (err) {
    return {ok: false, stdout: String(err?.stdout || ''), stderr: String(err?.stderr || err?.message || '')};
  }
}

const firstLine = text => String(text || '').trim().split('\n')[0] || null;

/** Checks `PATH` directories for a bare executable name using `exists`. */
export function findExecutableOnPath(name, {env = process.env, exists = existsSync} = {}) {
  if (!name || typeof name !== 'string') return null;
  const dirs = String(env?.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** Finds Homebrew in standard macOS locations or anywhere on `PATH`. */
export function resolveBrewPath({env = process.env, exists = existsSync} = {}) {
  const fixed = BREW_PATHS.find(path => exists(path));
  if (fixed) return fixed;
  return findExecutableOnPath('brew', {env, exists});
}

async function resolveChromeOk(chromePath, {env = process.env, exists = existsSync, runner = null} = {}) {
  if (!chromePath) return {ok: false, path: null};
  if (chromePath.includes('/') || chromePath.includes('\\')) {
    return {ok: Boolean(exists(chromePath)), path: chromePath};
  }
  const onPath = findExecutableOnPath(chromePath, {env, exists});
  if (onPath) return {ok: true, path: onPath};
  if (runner) {
    const whichRes = await runner('which', [chromePath]);
    if (whichRes?.ok) {
      return {ok: true, path: firstLine(whichRes.stdout) || chromePath};
    }
  }
  return {ok: false, path: chromePath};
}

/**
 * What the print and login paths need on this machine. The PDF rasterizer is
 * the first of pypdfium2 -> pdftoppm -> sips (macOS) that works.
 */
export async function probeDeps({
  runner = defaultRunner,
  platform = process.platform,
  chromePath = chromeBinary({platform}),
  exists = existsSync,
  python = null,
  env = process.env,
  checkCups = (runner === defaultRunner),
} = {}) {
  const pyCmd = python || (runner === defaultRunner ? await resolvePython() : 'python3');
  const pythonRes = await runner(pyCmd, ['--version']);
  const pyModule = async name => (pythonRes.ok ? (await runner(pyCmd, ['-c', `import ${name}`])).ok : false);
  const [pillow, pypdf, pypdfium2, chromeRes] = await Promise.all([
    pyModule('PIL'),
    pyModule('pypdf'),
    pyModule('pypdfium2'),
    resolveChromeOk(chromePath, {env, exists, runner}),
  ]);
  const pdftoppm = (await runner('pdftoppm', ['-v'])).ok;
  const sips = platform === 'darwin' ? (await runner('sips', ['--help'])).ok : false;
  const cfCmd = runner === defaultRunner
    ? (['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared'].find(p => exists(p)) || 'cloudflared')
    : 'cloudflared';
  const cloudflared = await runner(cfCmd, ['--version']);
  const rasterizer = pypdfium2 ? 'pypdfium2' : pdftoppm ? 'pdftoppm' : sips ? 'sips' : null;
  const result = {
    python3: {ok: pythonRes.ok, detail: pythonRes.ok ? firstLine(pythonRes.stdout || pythonRes.stderr) : null, path: pyCmd},
    pillow: {ok: pillow},
    pypdf: {ok: pypdf},
    rasterizer: {ok: Boolean(rasterizer), engine: rasterizer, available: {pypdfium2, pdftoppm, sips}},
    cloudflared: {ok: cloudflared.ok, detail: cloudflared.ok ? firstLine(cloudflared.stdout || cloudflared.stderr) : null, optional: true},
    chrome: chromeRes,
  };
  if (checkCups) {
    const lp = Boolean(exists('/usr/bin/lp'));
    const lpstat = Boolean(exists('/usr/bin/lpstat'));
    result.cups = {ok: lp && lpstat, lp, lpstat};
  }
  return result;
}

export const missingDeps = deps => Object.entries(deps).filter(([, check]) => !check.ok).map(([name]) => name);

/**
 * Installs only what probeDeps reports missing. It never upgrades a binary or
 * package that is already present (no --upgrade, no brew upgrade) and never
 * creates, adds or changes a printer.
 */
export async function setupEnsureDeps({
  runner = defaultRunner,
  platform = process.platform,
  env = process.env,
  nodeVersion = process.versions.node,
  probe = options => probeDeps(options),
  brewPath = () => resolveBrewPath({env}),
  detectPrinter = null,
  installCups = true,
  wsl = isWslEnvironment({os: platform, env}),
  timeoutMs = 300000,
} = {}) {
  const before = await probe({runner, platform, env});
  const attempts = [];
  const blockers = [];
  const run = async (id, cmd, args, cmdEnv = null) => {
    const result = await runner(cmd, args, {timeout: timeoutMs, env: cmdEnv});
    attempts.push({id, command: [cmd, ...args].join(' '), ok: result.ok});
    return result;
  };

  const nodeMajor = Number(String(nodeVersion || '').split('.')[0] || 0);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 22) {
    blockers.push({
      id: 'node_too_old',
      code: 'node_too_old',
      unblock: 'Install Node 22+ (macOS: brew install node@22; Linux: distro/NodeSource) and point your MCP host config at that Node 22 binary.',
    });
  }

  const pip = [];
  if (!before.pillow.ok) pip.push('Pillow');
  if (!before.pypdf.ok) pip.push('pypdf');
  if (!before.rasterizer.ok) pip.push('pypdfium2');
  const pyCmd = before.python3?.path || 'python3';
  if (pip.length && !before.python3.ok) {
    blockers.push({id: 'python3', unblock: 'Install Python 3 (https://www.python.org/downloads/), then run couriermcp_setup_ensure_deps again.'});
  } else if (pip.length) {
    let result = await run('python', pyCmd, ['-m', 'pip', 'install', '--user', ...pip]);
    if (!result.ok && /externally-managed-environment|PEP 668/i.test(`${result.stderr}\n${result.stdout}`)) {
      result = await run('python', pyCmd, ['-m', 'pip', 'install', '--user', '--break-system-packages', ...pip]);
    }
    if (!result.ok) blockers.push({id: 'python', unblock: `pip could not install ${pip.join(', ')}. Half-page label rendering needs them.`});
  }

  const brewInstall = async (id, args, label, why) => {
    if (platform !== 'darwin') {
      blockers.push({id, unblock: `Install ${label} with your system package manager. ${why}`});
      return;
    }
    const brew = await brewPath();
    if (!brew) {
      blockers.push({id, unblock: `Homebrew is not installed (https://brew.sh). ${why}`});
      return;
    }
    const result = await run(id, brew, args, BREW_ENV);
    if (!result.ok) blockers.push({id, unblock: `brew ${args.join(' ')} failed. ${why}`});
  };
  if (!before.chrome.ok) await brewInstall('chrome', ['install', '--cask', 'google-chrome'], 'Google Chrome', 'JD portal labels and JD web booking need Chrome.');
  if (!before.cloudflared.ok) await brewInstall('cloudflared', ['install', 'cloudflared'], 'cloudflared', 'Without it the phone sign-in link (mobileUrl) is unavailable; the desktop link still works.');

  if (before.cups && !before.cups.ok && !wsl) {
    if (platform === 'linux') {
      if (installCups) {
        const result = await run('cups', 'sudo', ['-n', 'apt-get', 'install', '-y', 'cups', 'cups-client']);
        if (!result.ok) {
          blockers.push({id: 'cups', unblock: 'Install cups and cups-client via your Linux package manager for physical printing.'});
        }
      } else {
        blockers.push({id: 'cups', unblock: 'Install cups and cups-client via your Linux package manager for physical printing.'});
      }
    } else if (platform === 'darwin') {
      blockers.push({id: 'cups', unblock: 'macOS system /usr/bin/lp or /usr/bin/lpstat is missing. Physical printing requires system CUPS.'});
    }
  }

  if (detectPrinter) {
    let printer = null;
    try {
      printer = await detectPrinter();
    } catch { /* no printer */ }
    if (!printer) blockers.push({id: 'default_printer', unblock: 'No default printer. Add one in your system printer settings; CourierMCP never adds printers.'});
  }

  const after = attempts.length ? await probe({runner, platform, env}) : before;
  return {
    state: blockers.length ? 'deps_with_blockers' : 'deps_ready',
    installed: missingDeps(before).filter(name => after[name]?.ok),
    alreadyPresent: Object.keys(before).filter(name => before[name].ok),
    attempts,
    blockers,
    deps: after,
  };
}
