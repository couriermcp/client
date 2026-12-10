import {execFileSync, spawn} from 'node:child_process';
import {createPublicKey, verify as cryptoVerify} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {lstat, mkdir, readlink} from 'node:fs/promises';
import {createServer as createNetServer} from 'node:net';
import {hostname} from 'node:os';
import {join} from 'node:path';
import {withLocalLock} from '../core/locks.mjs';

/**
 * Generic local Chrome DevTools runner. It knows nothing about any carrier:
 * every URL, selector and page-API name it acts on comes from a declarative
 * config the Worker signed with Ed25519, verified here against a pinned key.
 * Chrome runs on this machine only, headless, over --remote-debugging-pipe
 * (no TCP debugging port), with a dedicated profile under ~/.couriermcp.
 */

// Raw Ed25519 public keys (base64url, 32 bytes) of the Worker's web-config signer.
// Release builds pin the production key here; config/env may add more.
export const PINNED_WEB_CONFIG_PUBLIC_KEYS = Object.freeze([
  'rSwJ7eqpxPTXpd8vgE-AIOSry40R6U5-qNux8WFwN-U',
]);
export const WEB_CONFIG_SCHEMA = 'couriermcp.jd.web-config/2';
const MAX_CONFIG_STRING = 4096;

export const codeError = (code, extra = {}) => Object.assign(new Error(code), {code, ...extra});

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/** Plain JSON data only: no functions, no class instances, bounded depth and string size. */
export function assertDeclarativeConfig(value, path = '$', depth = 0) {
  if (depth > 32) throw codeError('web_config_invalid', {path});
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (value.length > MAX_CONFIG_STRING) throw codeError('web_config_invalid', {path});
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw codeError('web_config_invalid', {path});
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertDeclarativeConfig(item, `${path}[${index}]`, depth + 1));
    return;
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const key of Object.keys(value)) assertDeclarativeConfig(value[key], `${path}.${key}`, depth + 1);
    return;
  }
  throw codeError('web_config_invalid', {path});
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function trustedWebConfigKeys({config = null, env = process.env, pinned = PINNED_WEB_CONFIG_PUBLIC_KEYS} = {}) {
  const fromEnv = String(env?.COURIERMCP_WEB_CONFIG_PUBKEYS || '').split(',');
  const fromConfig = Array.isArray(config?.jd?.webConfigPublicKeys) ? config.jd.webConfigPublicKeys : [];
  return [...new Set([...pinned, ...fromConfig, ...fromEnv].map(key => String(key || '').trim()).filter(key => /^[A-Za-z0-9_-]{43}$/.test(key)))];
}

/**
 * Verifies the Worker's signed envelope against pinned keys and returns a frozen
 * copy of the config. The canonical text is recomputed here; the envelope's own
 * `canonical` field is never trusted.
 */
export function verifySignedWebConfig(signed, {trustedKeys = trustedWebConfigKeys()} = {}) {
  if (!trustedKeys.length) throw codeError('web_config_untrusted', {reason: 'no_pinned_key'});
  if (!signed || signed.alg !== 'ed25519' || typeof signed.signature !== 'string' || !signed.config) throw codeError('web_config_invalid');
  if (!trustedKeys.includes(signed.publicKeyRaw)) throw codeError('web_config_untrusted', {reason: 'key_not_pinned'});
  const config = JSON.parse(JSON.stringify(signed.config));
  assertDeclarativeConfig(config);
  let ok = false;
  try {
    const key = createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: signed.publicKeyRaw}, format: 'jwk'});
    ok = cryptoVerify(null, Buffer.from(canonicalJson(config), 'utf8'), key, Buffer.from(signed.signature, 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) throw codeError('web_config_untrusted', {reason: 'bad_signature'});
  if (config.schema !== WEB_CONFIG_SCHEMA || config.noRemoteCodeExecution !== true) throw codeError('web_config_invalid', {reason: 'schema'});
  if (!Array.isArray(config.allowedOrigins) || !config.allowedOrigins.every(origin => /^https:\/\/[a-z0-9.-]+$/.test(origin))) throw codeError('web_config_invalid', {reason: 'origins'});
  return deepFreeze(config);
}

/** Fetches and verifies the signed declarative config from the Worker. */
export async function loadSignedWebConfig(engine, {trustedKeys} = {}) {
  const config = await engine.getConfig();
  const worker = await engine.workerClient();
  const {data} = await worker.post('/v1/jd/web/config', {});
  return verifySignedWebConfig(data, {trustedKeys: trustedKeys || trustedWebConfigKeys({config})});
}

/** `(fn)(arg0, arg1, ...)` for Runtime.evaluate. fn must be self-contained (no closures). */
export function pageCall(fn, ...args) {
  if (typeof fn !== 'function') throw codeError('page_script_invalid');
  return `(${fn.toString()})(${args.map(arg => JSON.stringify(arg ?? null)).join(',')})`;
}

// --- Chrome process ---

const LINUX_CHROME = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];

export function chromeBinary({env = process.env, platform = process.platform, exists = existsSync} = {}) {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  if (platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (platform === 'win32') return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  return LINUX_CHROME.find(candidate => exists(candidate)) || 'google-chrome';
}

// A profile path that exists but is not a folder (e.g. a dangling symlink) makes
// Chrome fall back to the user's everyday profile; refuse it.
export function assertProfileUsable(profile) {
  let entry;
  try {
    entry = lstatSync(profile);
  } catch {
    return;
  }
  let target;
  try {
    target = entry.isSymbolicLink() ? statSync(profile) : entry;
  } catch {
    throw codeError('chrome_profile_missing');
  }
  if (!target.isDirectory()) throw codeError('chrome_profile_missing');
}

export function assertLaunchArgs(args) {
  if (!Array.isArray(args) || !args.includes('--remote-debugging-pipe') || !args.includes('--headless=new')) throw codeError('chrome_profile_required');
  if (!args.some(arg => String(arg).startsWith('--user-data-dir='))) throw codeError('chrome_profile_required');
  if (args.some(arg => /remote-debugging-port|use-mock-keychain/.test(String(arg)))) throw codeError('chrome_profile_required');
}

export function chromeArgs(profile) {
  if (typeof profile !== 'string' || !profile || profile.includes('\0')) throw codeError('chrome_profile_required');
  assertProfileUsable(profile);
  const args = ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-sync'];
  assertLaunchArgs(args);
  return args;
}

export function parseSingletonLock(target) {
  const match = /^(.*)-(\d+)$/.exec(String(target || ''));
  if (!match || !match[1]) return null;
  const pid = Number(match[2]);
  return Number.isInteger(pid) && pid > 0 ? {host: match[1], pid} : null;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/** Waits until no Chrome on this host holds the profile (stale same-host locks are ignored). */
export async function waitProfileUnlocked(dir, ms = 2000, {host = hostname(), isAlive = pidAlive, pollMs = 250, platform = process.platform} = {}) {
  const lock = join(dir, platform === 'win32' ? 'lockfile' : 'SingletonLock');
  const end = Date.now() + Math.max(0, ms);
  for (;;) {
    try {
      await lstat(lock);
    } catch {
      return true;
    }
    if (platform !== 'win32') {
      try {
        const parsed = parseSingletonLock(await readlink(lock));
        if (parsed && parsed.host === host && !isAlive(parsed.pid)) return true;
      } catch { /* keep waiting */ }
    }
    if (Date.now() >= end) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(10, end - Date.now()))));
  }
}

/**
 * Evaluates a page expression safely across immediate redirects (e.g. when an
 * expired session triggers a navigation that destroys the initial execution context).
 */
export async function readAcrossRedirect(page, expr, tries = 3, delayMs = 1500) {
  let lastErr = null;
  for (let i = 0; i < Math.max(1, tries); i++) {
    try {
      return await page.evaluate(expr);
    } catch (err) {
      lastErr = err;
      if (i < tries - 1) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastErr;
}

export const encodePipeMessage = text => Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0])]);

export function createPipeReader(onMessage) {
  let buffer = Buffer.alloc(0);
  return chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const end = buffer.indexOf(0);
      if (end < 0) return;
      const text = buffer.subarray(0, end).toString('utf8');
      buffer = buffer.subarray(end + 1);
      if (text) onMessage(text);
    }
  };
}

export class CdpSocket {
  constructor(transport, {timeoutMs = 60000} = {}) {
    this.transport = transport;
    this.timeoutMs = timeoutMs;
    this.next = 1;
    this.pending = new Map();
    this.waiters = [];
    this.closed = null;
    transport.onMessage(text => this.deliver(text));
  }

  deliver(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(codeError('cdp_failed', {detail: String(message.error.message || '').slice(0, 120)}));
      else pending.resolve(message.result || {});
      return;
    }
    if (!message.method) return;
    this.waiters = this.waiters.filter(waiter => {
      if (waiter.method !== message.method || waiter.sessionId !== message.sessionId) return true;
      clearTimeout(waiter.timer);
      waiter.resolve(message.params || {});
      return false;
    });
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(codeError('cdp_failed', {detail: 'timeout'}));
      }, this.timeoutMs);
      this.pending.set(id, {resolve, reject, timer});
      this.transport.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
    });
  }

  waitFor(method, sessionId, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      const waiter = {method, sessionId, resolve, reject, timer: null};
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter(item => item !== waiter);
        reject(codeError('page_timeout'));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  fail(error) {
    this.closed = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters = [];
  }

  close() {
    this.transport.close();
  }
}

export const PRINT_STUB = '(() => { window.print = () => { window.__couriermcpPrintSuppressed = true; }; })();';

export function originAllowed(url, allowedOrigins) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && allowedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

export class CdpPage {
  constructor(socket, sessionId, targetId, {allowedOrigins = []} = {}) {
    this.socket = socket;
    this.sessionId = sessionId;
    this.targetId = targetId;
    this.allowedOrigins = allowedOrigins;
  }

  async navigate(url, {timeoutMs} = {}) {
    if (!originAllowed(url, this.allowedOrigins)) throw codeError('page_origin_denied');
    const loaded = this.socket.waitFor('Page.loadEventFired', this.sessionId, timeoutMs);
    await this.socket.send('Page.navigate', {url}, this.sessionId);
    await loaded;
  }

  async evaluate(expression) {
    const result = await this.socket.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, this.sessionId);
    if (result.exceptionDetails) throw codeError('cdp_failed', {detail: 'page_exception'});
    return result.result?.value;
  }

  async close() {
    await this.socket.send('Target.closeTarget', {targetId: this.targetId});
  }
}

/**
 * On macOS, Chrome encrypts cookies with Login Keychain ("Chrome Safe Storage").
 * A process running in a non-Aqua launchd session (e.g. over SSH: "Background")
 * gets errSecInteractionNotAllowed (-25308), causing Chrome to wipe saved cookies.
 */
export function probeMacKeychainSession({platform = process.platform, execFileSyncImpl = execFileSync} = {}) {
  if (platform !== 'darwin') return {ok: true, session: 'non_darwin'};
  try {
    const out = String(execFileSyncImpl('/bin/launchctl', ['managername'], {encoding: 'utf8', timeout: 2000}) || '').trim();
    if (!out) return {ok: true, session: 'unknown'};
    return {ok: out === 'Aqua', session: out};
  } catch {
    return {ok: true, session: 'unknown'};
  }
}

/** Starts headless Chrome on a dedicated profile, speaking CDP over fds 3/4. */
export function launchChrome({profile, binary = chromeBinary(), spawnImpl = spawn, allowedOrigins = [], platform = process.platform, checkKeychainSession = (spawnImpl === spawn), execFileSyncImpl = execFileSync} = {}) {
  if (checkKeychainSession && platform === 'darwin') {
    const kc = probeMacKeychainSession({platform, execFileSyncImpl});
    if (!kc.ok) {
      throw codeError('macos_keychain_session_required', {
        session: kc.session,
        hint: 'Headless Chrome cannot access macOS Login Keychain from a Background/SSH session (which would wipe saved cookies). Run CourierMCP from macOS Terminal or via the Aqua LaunchAgent (service/macos/com.couriermcp.server.plist).',
      });
    }
  }
  const args = chromeArgs(profile);
  const child = spawnImpl(binary, args, {stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']});
  const socket = new CdpSocket({
    send(text) { child.stdio[3].write(encodePipeMessage(text)); },
    onMessage(handler) { child.stdio[4].on('data', createPipeReader(handler)); },
    close() { child.kill('SIGTERM'); },
  });
  child.stderr?.resume?.();
  child.on?.('exit', () => socket.fail(codeError('browser_exited')));
  child.on?.('error', err => socket.fail(codeError(err?.code === 'ENOENT' ? 'chrome_missing' : 'browser_exited')));
  return {
    args,
    async newPage() {
      const created = await socket.send('Target.createTarget', {url: 'about:blank', background: true});
      const attached = await socket.send('Target.attachToTarget', {targetId: created.targetId, flatten: true});
      await socket.send('Page.enable', {}, attached.sessionId);
      await socket.send('Page.addScriptToEvaluateOnNewDocument', {source: PRINT_STUB}, attached.sessionId);
      return new CdpPage(socket, attached.sessionId, created.targetId, {allowedOrigins});
    },
    close() {
      socket.close();
      child.kill?.('SIGTERM');
    },
  };
}

/**
 * Checks whether an interactive graphical display is available for opening
 * a visible Chrome sign-in window. Accepts either `(platform, env)` or `({platform, env})`.
 */
export function hasInteractiveDisplay(platformOrOpts = process.platform, envArg = process.env) {
  let platform = process.platform;
  let env = process.env;
  if (platformOrOpts && typeof platformOrOpts === 'object') {
    platform = platformOrOpts.platform ?? process.platform;
    env = platformOrOpts.env ?? process.env;
  } else {
    platform = platformOrOpts ?? process.platform;
    env = envArg ?? process.env;
  }
  if (platform === 'darwin' || platform === 'win32') return true;
  return Boolean(String(env?.DISPLAY || '').trim() || String(env?.WAYLAND_DISPLAY || '').trim());
}

/** Allocates an unused loopback-only TCP port on 127.0.0.1 for passive CDP tab inspection. */
export function allocateFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Passively reads Chrome's loopback `/json/list` endpoint with a short timeout.
 * Never navigates, attaches, or injects scripts into any tab.
 */
export async function inspectCdpTabs(debugPort, {fetchImpl = fetch, timeoutMs = 1500} = {}) {
  const port = Number(debugPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res?.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list
      .filter(entry => entry && entry.type === 'page')
      .map(entry => ({
        id: String(entry.id || entry.targetId || ''),
        targetId: String(entry.targetId || entry.id || ''),
        type: 'page',
        url: String(entry.url || ''),
        title: String(entry.title || ''),
      }));
  } catch {
    return [];
  }
}

function isLoginPageUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const pathAndQuery = `${u.pathname}${u.search}`.toLowerCase();
    if (host.startsWith('passport.') || host.includes('.passport.') || host.startsWith('plogin.') || host.startsWith('sso.') || host === 'safe.jd.com' || host === 'aq.jd.com') return true;
    if (/\/(login|signin|sso|passport|verify|captcha|risk|auth|check|callback|bind)(\/|$|\?)/i.test(pathAndQuery)) return true;
    if (/[?&](returnurl|redirect|backurl)=/i.test(u.search)) return true;
    return false;
  } catch {
    return false;
  }
}

function hostMatchesChannel(hostnameLower, channel, allowedHosts) {
  if (allowedHosts.size > 0 && allowedHosts.has(hostnameLower)) return true;
  if (channel === 'jd.portal') {
    return hostnameLower === 'wl.jdl.com' || hostnameLower === 'logistics-center.jdl.com';
  }
  return hostnameLower === 'jdl.com' || hostnameLower.endsWith('.jdl.com');
}

/**
 * Passive URL classifier for GUI browser sign-in windows. Never inspects DOM or
 * cookies; only watches tab URLs returned by `inspectCdpTabs(debugPort)`.
 */
export function detectSignedInTab(tabs, loginSeen = new Set(), {channel = 'jd.portal', launchUrl = '', webConfig = null} = {}) {
  if (!Array.isArray(tabs) || tabs.length === 0) return false;
  const allowedHosts = new Set();
  for (const origin of Array.isArray(webConfig?.allowedOrigins) ? webConfig.allowedOrigins : []) {
    try {
      allowedHosts.add(new URL(origin).hostname.toLowerCase());
    } catch { /* ignore */ }
  }
  let detected = false;
  for (const tab of tabs) {
    const rawUrl = String(tab?.url || '');
    if (!rawUrl.startsWith('https://')) continue;
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    const tabId = String(tab.targetId || tab.id || rawUrl);
    const loginLike = isLoginPageUrl(rawUrl);
    if (loginLike) {
      loginSeen.add(tabId);
      continue;
    }
    if (!hostMatchesChannel(parsed.hostname.toLowerCase(), channel, allowedHosts)) continue;
    if (channel === 'jd.portal') {
      detected = true;
    } else if (loginSeen.has(tabId) || loginSeen.size > 0 || (launchUrl && rawUrl !== launchUrl)) {
      detected = true;
    }
  }
  return detected;
}

/**
 * Visible Chrome for a human sign-in on a dedicated profile. When `debugPort` is
 * omitted, no debugging channel is opened. When `debugPort` is supplied (loopback
 * only), passive read-only `/json/list` tab inspection can detect sign-in early.
 */
export function guiChromeArgs(profile, url, allowedOrigins, {debugPort = null, headless = false, windowSize = null} = {}) {
  if (typeof profile !== 'string' || !profile || profile.includes('\0')) throw codeError('chrome_profile_required');
  assertProfileUsable(profile);
  if (!originAllowed(url, allowedOrigins || [])) throw codeError('page_origin_denied');
  const args = [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-sync'];
  if (debugPort != null) {
    const port = Number(debugPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw codeError('chrome_profile_required');
    if (headless) args.push('--headless=new');
    args.push(`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--window-size=${windowSize || '1280,820'}`);
  }
  args.push('--new-window', url);
  return args;
}

function writeGuiProfilePreferences(profile) {
  try {
    const defaultDir = join(profile, 'Default');
    const prefsPath = join(defaultDir, 'Preferences');
    mkdirSync(defaultDir, {recursive: true, mode: 0o700});
    let current = {};
    try {
      current = JSON.parse(readFileSync(prefsPath, 'utf8'));
      if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
    } catch { /* fresh profile */ }
    const next = {
      ...current,
      credentials_enable_service: false,
      credentials_enable_autosignin: false,
      profile: {
        ...(current.profile && typeof current.profile === 'object' ? current.profile : {}),
        password_manager_enabled: false,
        exit_type: 'Normal',
        exited_cleanly: true,
      },
      session: {
        ...(current.session && typeof current.session === 'object' ? current.session : {}),
        restore_on_startup: 5,
      },
    };
    writeFileSync(prefsPath, `${JSON.stringify(next, null, 2)}\n`, {encoding: 'utf8', mode: 0o600});
  } catch { /* non-fatal if profile dir is read-only or virtual in tests */ }
}

export function launchChromeGui(options = {}) {
  const {
    profile,
    url,
    allowedOrigins,
    binary = chromeBinary(),
    spawnImpl = spawn,
    platform = process.platform,
    env = process.env,
    debugPort = null,
    checkDisplay,
    allowHeadlessFallback = false,
  } = options;
  const hasExplicitDisplayContext = Object.hasOwn(options, 'platform') || Object.hasOwn(options, 'env');
  const shouldCheckDisplay = checkDisplay === true || (checkDisplay !== false && (spawnImpl === spawn || hasExplicitDisplayContext));
  let useHeadless = false;
  if (shouldCheckDisplay && !hasInteractiveDisplay(platform, env)) {
    if (allowHeadlessFallback && debugPort != null) {
      useHeadless = true;
    } else {
      throw codeError('interactive_browser_unavailable');
    }
  }
  const args = guiChromeArgs(profile, url, allowedOrigins, {debugPort, headless: useHeadless});
  if (!useHeadless && args.some(arg => /--headless|--remote-debugging-pipe/.test(String(arg)))) throw codeError('chrome_profile_required');
  if (debugPort == null && args.some(arg => /remote-debugging/.test(String(arg)))) throw codeError('chrome_profile_required');
  writeGuiProfilePreferences(profile);
  let cmd = binary;
  let spawnArgs = args;
  // On macOS, launching Chrome via `/usr/bin/open -na` avoids focus/window-server quirks.
  // Keep direct binary invocation when headless or when a custom spawnImpl is injected (e.g. unit tests).
  if (!useHeadless && platform === 'darwin' && spawnImpl === spawn && typeof binary === 'string') {
    const appMatch = /^(.*\.app)(?:\/|$)/.exec(binary);
    if (appMatch) {
      cmd = '/usr/bin/open';
      spawnArgs = ['-na', appMatch[1], '--args', ...args];
    }
  }
  const child = spawnImpl(cmd, spawnArgs, {stdio: 'ignore', detached: true});
  child.on?.('error', () => {});
  child.unref?.();
  return {args, pid: child.pid ?? null, debugPort: debugPort ?? null, headless: useHeadless};
}

/**
 * One headless session on one profile under the coarse `chrome` lock:
 * withChromeSession(..., async page => ...). `launch` is injectable for tests.
 */
export async function withChromeSession({dataDir, profileDir, profileName, allowedOrigins, launch = launchChrome, waitUnlocked = waitProfileUnlocked}, fn) {
  if (!Array.isArray(allowedOrigins) || !allowedOrigins.length) throw codeError('web_config_invalid', {reason: 'origins'});
  return withLocalLock(dataDir, 'chrome', async () => {
    await mkdir(profileDir, {recursive: true, mode: 0o700});
    if (!(await waitUnlocked(profileDir))) throw codeError('profile_in_use');
    const browser = await launch({profile: profileDir, allowedOrigins});
    let page;
    try {
      page = await browser.newPage();
      return await fn(page);
    } finally {
      await page?.close?.().catch?.(() => {});
      browser.close();
    }
  }, {waitMs: 30000});
}
