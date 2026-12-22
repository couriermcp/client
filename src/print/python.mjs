import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

export const PYTHON_CANDIDATES = Object.freeze([
  'python3',
  '/usr/bin/python3',
  '/opt/homebrew/bin/python3',
  '/usr/local/bin/python3',
]);

export const WINDOWS_PYTHON_CANDIDATES = Object.freeze([
  'python.exe',
  'python',
  'py',
]);

let cachedPython = null;

export const isPythonCommand = cmd => typeof cmd === 'string' && /(?:^|[\\/])python3?(?:\.\d+)?(?:\.exe)?$|^py$/i.test(cmd);

async function probeModules(cmd, modules, execImpl) {
  const code = modules.length ? modules.map(name => `import ${name}`).join(';') : 'import sys';
  try {
    await execImpl(cmd, ['-c', code], {timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true});
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the best local python3 binary for half-page label rendering.
 * Prefers COURIERMCP_PYTHON if set, otherwise the first candidate that has
 * Pillow + pypdf, then Pillow alone, then any working python3.
 */
export async function resolvePython({execImpl = execFileAsync, env = process.env, platform = process.platform, candidates = null, useCache = execImpl === execFileAsync && env === process.env && candidates === null} = {}) {
  const override = typeof env?.COURIERMCP_PYTHON === 'string' ? env.COURIERMCP_PYTHON.trim() : '';
  if (override) return override;
  if (useCache && cachedPython) return cachedPython;
  const defaults = platform === 'win32' ? WINDOWS_PYTHON_CANDIDATES : PYTHON_CANDIDATES;
  const list = [...new Set((candidates || defaults).filter(Boolean))];
  let withPil = null;
  let working = null;
  for (const cmd of list) {
    if (await probeModules(cmd, ['PIL', 'pypdf'], execImpl)) {
      if (useCache) cachedPython = cmd;
      return cmd;
    }
    if (!withPil && (await probeModules(cmd, ['PIL'], execImpl))) withPil = cmd;
    if (!working && (await probeModules(cmd, [], execImpl))) working = cmd;
  }
  const chosen = withPil || working || 'python3';
  if (useCache) cachedPython = chosen;
  return chosen;
}

export function resetPythonCache() {
  cachedPython = null;
}
