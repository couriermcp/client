import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {promisify} from 'node:util';
import {hasInteractiveDisplay, probeMacKeychainSession} from '../browser/cdp.mjs';
import {BatchStore} from '../core/batch-store.mjs';
import {CLIENT_VERSION, loadConfig, maskedConfigView} from '../core/config-store.mjs';
import {CourierEngine} from '../core/engine.mjs';
import {defaultDataDir} from '../core/paths.mjs';
import {detectDefaultPrinter, isWslEnvironment} from '../print/spooler.mjs';
import {defaultRunner, findExecutableOnPath, probeDeps} from './ensure-deps.mjs';
import {evaluateUpdateState} from './update.mjs';

const CLOUD_SYNC_PATH_RE = /(?:Dropbox|iCloud|Mobile Documents|OneDrive)/i;

const execFileAsync = promisify(execFile);
const WSL_POWERSHELL_FALLBACK = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

async function probeCommand(cmd, args = ['--version']) {
  try {
    const {stdout} = await execFileAsync(cmd, args, {timeout: 3000});
    return {installed: true, output: stdout.trim().split('\n')[0]};
  } catch {
    return {installed: false, output: null};
  }
}

export function probeCupsBinaries({exists = existsSync} = {}) {
  const lp = Boolean(exists('/usr/bin/lp'));
  const lpstat = Boolean(exists('/usr/bin/lpstat'));
  return {ok: lp && lpstat, lp, lpstat};
}

export function probeWslHostPrint({wsl = isWslEnvironment(), exists = existsSync, env = process.env} = {}) {
  if (!wsl) return false;
  const hasPs = Boolean(findExecutableOnPath('powershell.exe', {env, exists}) || exists(WSL_POWERSHELL_FALLBACK));
  const hasWslPath = Boolean(findExecutableOnPath('wslpath', {env, exists}) || exists('/usr/bin/wslpath'));
  return hasPs && hasWslPath;
}

export function buildDoctorGaps({nodeOk, pythonOk, deps, cupsOk, wslHostPrintOk, printer}) {
  const gaps = [];
  if (!nodeOk) gaps.push({code: 'node_too_old', need: 'Node 22+ (install before registering MCP server; macOS: brew install node@22)'});
  if (!pythonOk) gaps.push({code: 'python3_missing', need: 'python3'});
  if (!deps.pillow?.ok) gaps.push({code: 'pillow_missing', need: 'python3 -m pip install --user Pillow'});
  if (!deps.pypdf?.ok) gaps.push({code: 'pypdf_missing', need: 'python3 -m pip install --user pypdf'});
  if (!deps.rasterizer?.ok) gaps.push({code: 'rasterizer_missing', need: 'python3 -m pip install --user pypdfium2'});
  if (!deps.chrome?.ok) gaps.push({code: 'chrome_missing', need: 'Google Chrome / Chromium'});
  if (!deps.cloudflared?.ok) gaps.push({code: 'cloudflared_missing', need: 'cloudflared (for mobile trycloudflare sign-in link)'});
  if (!cupsOk && !wslHostPrintOk) gaps.push({code: 'cups_missing', need: 'CUPS (/usr/bin/lp and /usr/bin/lpstat)'});
  if (!printer) {
    gaps.push({
      code: 'default_printer_missing',
      need: wslHostPrintOk && !cupsOk
        ? 'Set a default physical printer in Windows Settings → Printers & Scanners (or configure a WSL CUPS printer)'
        : 'Set a default printer in System Settings → Printers & Scanners',
    });
  }
  return gaps;
}

export async function runDoctor({
  dataDir = defaultDataDir(),
  fetchImpl = fetch,
  engine = null,
  runner = defaultRunner,
  platform = process.platform,
  env = process.env,
  nodeVersion = process.versions.node,
  detectPrinter = detectDefaultPrinter,
  probe = probeDeps,
  exists = existsSync,
  checkCups = null,
  checkWslHostPrint = null,
  wsl = null,
  batch = null,
  activeActions = null,
} = {}) {
  const courier = engine || new CourierEngine({dataDir, config: await loadConfig(dataDir), fetchImpl});
  const config = await courier.getConfig();
  const status = await courier.getStatus();
  const isWsl = wsl === null ? isWslEnvironment({os: platform, env}) : Boolean(wsl);

  const loadBatchCounts = async () => {
    if (batch) return batch;
    try {
      const store = courier.batch || new BatchStore(courier.dataDir);
      const queue = await store.load();
      const items = Array.isArray(queue?.items) ? queue.items : [];
      return {
        revision: Number(queue?.revision) || 0,
        total: items.length,
        queued: items.filter(i => i.state === 'queued').length,
        uncertain: items.filter(i => i.state === 'book_uncertain').length,
      };
    } catch {
      return {revision: 0, total: 0, queued: 0, uncertain: 0};
    }
  };

  const [python3, printer, deps, channels, batchSummary] = await Promise.all([
    runner === defaultRunner ? probeCommand('python3', ['--version']).then(r => ({ok: r.installed, detail: r.output})) : null,
    Promise.resolve().then(() => detectPrinter()).catch(() => null),
    probe({runner, platform, env}),
    courier.sessions.assessChannels(),
    loadBatchCounts(),
  ]);

  const cups = checkCups ? await checkCups() : (deps.cups || probeCupsBinaries({exists}));
  const wslHostPrintOk = checkWslHostPrint
    ? Boolean(await checkWslHostPrint())
    : probeWslHostPrint({wsl: isWsl, exists, env});

  const nodeMajor = Number(String(nodeVersion || '').split('.')[0] || 0);
  const nodeOk = Number.isInteger(nodeMajor) && nodeMajor >= 22;
  const pythonCheck = python3 || deps.python3 || {ok: false};
  const cupsOk = Boolean(cups?.ok);

  const macosAquaSession = (platform === 'darwin' && runner === defaultRunner)
    ? probeMacKeychainSession({platform})
    : {ok: true, session: platform === 'darwin' ? 'mock' : 'non_darwin'};

  const cloudSyncWarning = CLOUD_SYNC_PATH_RE.test(String(courier.dataDir || ''));
  const update = evaluateUpdateState({
    currentVersion: CLIENT_VERSION,
    minClientVersion: status.worker?.min_client_version || null,
    latestClientVersion: status.worker?.latest_client_version || null,
  });
  const worker = {
    reachable: Boolean(status.worker?.reachable),
    ...(status.worker?.version ? {version: status.worker.version} : {}),
    ...(status.worker?.access_mode ? {accessMode: status.worker.access_mode} : {}),
    minClientVersion: update.minClientVersion,
    latestClientVersion: update.latestClientVersion,
    minClientSatisfied: update.minClientSatisfied,
    updateAvailable: update.updateAvailable,
    ...(status.worker?.error ? {error: status.worker.error} : {}),
  };

  const gaps = buildDoctorGaps({
    nodeOk,
    pythonOk: Boolean(pythonCheck.ok),
    deps,
    cupsOk,
    wslHostPrintOk,
    printer,
  });
  if (cloudSyncWarning) {
    gaps.push({
      code: 'cloud_sync_data_dir',
      need: 'Move COURIERMCP_HOME / dataDir out of Dropbox, iCloud, or OneDrive to a local non-synced directory (default ~/.couriermcp).',
    });
  }
  if (!update.minClientSatisfied) {
    gaps.push({
      code: 'client_upgrade_required',
      need: `Upgrade @couriermcp/client to ${update.minClientVersion} or newer (\`couriermcp update\` or \`npm install -g @couriermcp/client@latest\`).`,
    });
  }
  if (platform === 'darwin' && !macosAquaSession.ok) {
    gaps.push({
      code: 'macos_background_session',
      need: 'Run CourierMCP inside a macOS Aqua desktop session or via LaunchAgent (service/macos/com.couriermcp.server.plist) so Chrome can access Login Keychain cookies.',
    });
  }

  const capabilities = {
    platform,
    interactiveBrowser: Boolean(deps.chrome?.ok) && hasInteractiveDisplay(platform, env),
    physicalPrint: (cupsOk || wslHostPrintOk) && Boolean(printer),
    cloudflared: Boolean(deps.cloudflared?.ok),
    sfRenderReady: Boolean(pythonCheck.ok && deps.pillow?.ok),
    jdRenderReady: Boolean(pythonCheck.ok && deps.pillow?.ok && deps.pypdf?.ok && deps.rasterizer?.ok),
  };

  const installableCodes = new Set([
    'python3_missing',
    'pillow_missing',
    'pypdf_missing',
    'rasterizer_missing',
    'chrome_missing',
    'cloudflared_missing',
    'cups_missing',
  ]);
  const depsReady = nodeOk && !gaps.some(g => installableCodes.has(g.code));

  const senderConfigured = Boolean(
    String(config.sender?.name || '').trim()
    && /^\d{8}$/.test(String(config.sender?.phone || '').trim())
    && String(config.sender?.address || '').trim(),
  );
  const configReady = senderConfigured;

  const sfAppActive = Boolean(channels['sf.app']?.active);
  const sfWebActive = Boolean(channels['sf.website']?.active);
  const sfAuthReady = configReady ? (sfAppActive && sfWebActive) : null;

  const jdBookChannel = config.jd?.bookChannel || 'auto';
  const jdPay = config.jd?.defaultPayMethod || 'sender';
  const jdNeedsApp = jdBookChannel === 'app' || (jdBookChannel === 'auto' && (jdPay === 'sender' || jdPay === 'monthly'));
  const jdNeedsWebSend = jdBookChannel === 'web' || (jdBookChannel === 'auto' && jdPay !== 'sender' && jdPay !== 'monthly');
  const jdAppActive = Boolean(channels['jd.app']?.active);
  const jdWebSendActive = Boolean(channels['jd.web_send']?.active);
  const jdPortalActive = Boolean(channels['jd.portal']?.active);
  const jdSendReady = (!jdNeedsApp || jdAppActive) && (!jdNeedsWebSend || jdWebSendActive);
  const jdAuthReady = configReady ? (jdSendReady && jdPortalActive) : null;

  const printRenderReady = Boolean(capabilities.sfRenderReady && capabilities.jdRenderReady);
  const physicalPrintReady = capabilities.physicalPrint;
  const anyAuthReady = Boolean(sfAuthReady || jdAuthReady);
  const readyForDryRun = Boolean(depsReady && configReady && anyAuthReady && printRenderReady);

  const onboarding = {
    depsReady,
    configReady,
    sfAuthReady,
    jdAuthReady,
    printRenderReady,
    physicalPrintReady,
    readyForDryRun,
  };

  let nextStep = {
    tool: 'couriermcp_shipment_draft',
    args: {},
    hint: physicalPrintReady
      ? 'Environment, config, auth, and half-page label rendering are ready. Run a dry-run couriermcp_shipment_draft to verify before booking.'
      : 'Environment, config, auth, and half-page label preview are ready (no default physical printer configured yet). Run couriermcp_shipment_draft to dry-run.',
  };

  if (!nodeOk) {
    nextStep = {tool: '', args: {}, hint: 'Install Node 22+ and point your MCP host configuration to the Node 22 binary.'};
  } else if (!depsReady) {
    nextStep = {tool: 'couriermcp_setup_ensure_deps', args: {}, hint: 'Missing dependencies detected; call couriermcp_setup_ensure_deps to install missing packages/tools.'};
  } else if (!configReady) {
    nextStep = {tool: 'couriermcp_config_set', args: {}, hint: 'Configure sender name, 8-digit HK phone, and address with couriermcp_config_set.'};
  } else if (config.defaultCarrier === 'sf' && !sfAppActive) {
    nextStep = {tool: 'couriermcp_auth_login', args: {channel: 'sf.app'}, hint: 'Sign in to SF Express HK App via couriermcp_auth_login({channel:"sf.app"}).' };
  } else if (config.defaultCarrier === 'sf' && !sfWebActive) {
    nextStep = {tool: 'couriermcp_auth_renew', args: {channel: 'sf.website'}, hint: 'Renew SF Express HK website cookies via couriermcp_auth_renew({channel:"sf.website"}).' };
  } else if (config.defaultCarrier === 'jd' && jdNeedsApp && !jdAppActive) {
    nextStep = {tool: 'couriermcp_auth_login', args: {channel: 'jd.app'}, hint: 'Sign in to JD Logistics App via couriermcp_auth_login({channel:"jd.app"}).' };
  } else if (config.defaultCarrier === 'jd' && jdNeedsWebSend && !jdWebSendActive) {
    nextStep = {tool: 'couriermcp_auth_login', args: {channel: 'jd.web_send'}, hint: 'Sign in to JD Web Send via couriermcp_auth_login({channel:"jd.web_send"}).' };
  } else if (config.defaultCarrier === 'jd' && !jdPortalActive) {
    nextStep = {tool: 'couriermcp_auth_login', args: {channel: 'jd.portal'}, hint: 'Sign in to JD Merchant Portal via couriermcp_auth_login({channel:"jd.portal"}).' };
  } else if (!anyAuthReady) {
    nextStep = {tool: 'couriermcp_auth_login', args: {channel: 'sf.app'}, hint: 'Sign in to at least one courier channel via couriermcp_auth_login.'};
  }

  const actionsList = Array.isArray(activeActions)
    ? activeActions
    : (courier._actions ? courier._actions.listActive() : []);

  const ok = Boolean(nodeOk && depsReady && worker.reachable && worker.minClientSatisfied && !cloudSyncWarning);

  return {
    ok,
    clientVersion: CLIENT_VERSION,
    dataDir: courier.dataDir,
    cloudSyncWarning,
    platform,
    wsl: isWsl,
    worker,
    update,
    checks: {
      node22Plus: {ok: nodeOk, version: nodeVersion},
      apiKeyConfigured: {ok: Boolean(config.apiKey)},
      workerReachable: {ok: Boolean(status.worker?.reachable), detail: status.worker},
      python3: pythonCheck,
      defaultPrinter: {ok: Boolean(printer), name: printer},
      cups,
      wslHostPrint: {ok: wslHostPrintOk},
      pillow: deps.pillow,
      pypdf: deps.pypdf,
      rasterizer: deps.rasterizer,
      cloudflared: deps.cloudflared,
      chrome: deps.chrome,
      ...(platform === 'darwin' ? {macosAquaSession} : {}),
    },
    cups,
    wslHostPrint: wslHostPrintOk,
    capabilities,
    gaps,
    onboarding,
    nextStep,
    batch: batchSummary,
    activeActions: actionsList,
    channels,
    config: maskedConfigView(config),
    sessions: status.sessions,
  };
}
