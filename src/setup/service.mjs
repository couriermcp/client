import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BIN_PATH = resolve(PACKAGE_ROOT, 'bin/couriermcp.mjs');

const TARGET_SPECS = Object.freeze({
  watch: {
    subcommand: 'watch',
    macLabel: 'com.couriermcp.watch',
    linuxUnit: 'couriermcp-watch.service',
    description: 'CourierMCP Outbound Relay Watcher (Mobile Links & Remote MCP)',
    logName: 'couriermcp-watch.err.log',
  },
  serve: {
    subcommand: 'serve',
    macLabel: 'com.couriermcp.server',
    linuxUnit: 'couriermcp.service',
    description: 'CourierMCP Local REST & Streamable HTTP MCP Server',
    logName: 'couriermcp.err.log',
  },
});

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function quoteSystemdArg(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, () => '$$').replace(/%/g, '%%')}"`;
}

function quoteSystemdEnvAssign(value) {
  // systemd does not expand $ in Environment= assignments, so preserve literal $.
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

function quoteSystemdValue(value) {
  return String(value).replace(/\r?\n/g, ' ').replace(/%/g, '%%');
}

function resolveTargets(target = 'watch') {
  const key = String(target || 'watch').toLowerCase();
  if (key === 'both') return ['watch', 'serve'];
  if (TARGET_SPECS[key]) return [key];
  throw Object.assign(new Error(`Invalid service target: ${target}. Use watch, serve, or both.`), {code: 'validation_error'});
}

export function serviceFilePath(target, {platform = process.platform, home = homedir()} = {}) {
  const spec = TARGET_SPECS[target];
  if (!spec) throw Object.assign(new Error(`Invalid service target: ${target}`), {code: 'validation_error'});
  if (platform === 'darwin') return join(home, 'Library', 'LaunchAgents', `${spec.macLabel}.plist`);
  if (platform === 'linux') return join(home, '.config', 'systemd', 'user', spec.linuxUnit);
  throw Object.assign(new Error(`Background service installation is supported on macOS and Linux (detected: ${platform}).`), {code: 'unsupported_platform'});
}

export function renderServiceUnit(target, {
  platform = process.platform,
  nodePath = process.execPath,
  binPath = BIN_PATH,
  workingDir = PACKAGE_ROOT,
  dataDir = null,
  home = homedir(),
} = {}) {
  const spec = TARGET_SPECS[target];
  const args = [nodePath, binPath, spec.subcommand, ...(dataDir ? ['--data-dir', dataDir] : [])];

  if (platform === 'darwin') {
    const logPath = join(home, '.couriermcp', spec.logName);
    const pathEnv = `${dirname(nodePath)}:/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
    const argLines = args.map(a => `    <string>${escapeXml(a)}</string>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(spec.macLabel)}</string>
  <key>ProgramArguments</key>
  <array>
${argLines}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(workingDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(pathEnv)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;
  }

  if (platform === 'linux') {
    const execLine = args.map(quoteSystemdArg).join(' ');
    const pathEnv = `${dirname(nodePath)}:/usr/local/bin:/usr/bin:/bin`;
    return `[Unit]
Description=${spec.description}
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${quoteSystemdValue(workingDir)}
ExecStart=${execLine}
Restart=on-failure
RestartSec=5
Environment=${quoteSystemdEnvAssign(`PATH=${pathEnv}`)}

[Install]
WantedBy=default.target
`;
  }

  throw Object.assign(new Error(`Unsupported platform for service templates: ${platform}`), {code: 'unsupported_platform'});
}

export async function installServices({
  target = 'watch',
  dryRun = false,
  force = false,
  platform = process.platform,
  home = homedir(),
  nodePath = process.execPath,
  binPath = BIN_PATH,
  dataDir = null,
  execImpl = execFileAsync,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
  const targets = resolveTargets(target);
  const results = [];
  const nodePathNote = /\/(Cellar|\.nvm|fnm)\//.test(nodePath)
    ? `Note: ${nodePath} is version-specific; re-run \`couriermcp service install --force\` after upgrading Node via Homebrew/nvm.`
    : null;

  for (const each of targets) {
    const file = serviceFilePath(each, {platform, home});
    const content = renderServiceUnit(each, {platform, nodePath, binPath, dataDir, home});
    const exists = existsSync(file);
    if (exists && !force && !dryRun) {
      throw Object.assign(new Error(`Service file already exists: ${file}. Pass --force to overwrite.`), {code: 'service_exists', file});
    }
    if (dryRun) {
      results.push({target: each, file, exists, dryRun: true, content});
      continue;
    }
    await mkdir(dirname(file), {recursive: true});
    if (platform === 'darwin') await mkdir(join(home, '.couriermcp'), {recursive: true, mode: 0o700});
    await writeFile(file, content, 'utf8');

    let loaded = false;
    let loadNote = null;
    try {
      if (platform === 'darwin' && uid != null) {
        const domain = `gui/${uid}`;
        await execImpl('launchctl', ['bootout', domain, file]).catch(() => {});
        await execImpl('launchctl', ['bootstrap', domain, file]);
        loaded = true;
      } else if (platform === 'linux') {
        await execImpl('systemctl', ['--user', 'daemon-reload']);
        await execImpl('systemctl', ['--user', 'enable', '--now', TARGET_SPECS[each].linuxUnit]);
        loaded = true;
      }
    } catch (err) {
      loadNote = `Service file written to ${file}, but automatic reload failed (${err?.message || 'load_failed'}). Reload manually in your desktop session.`;
    }
    results.push({target: each, file, installed: true, loaded, ...(loadNote ? {note: loadNote} : {})});
  }

  return {
    platform,
    services: results,
    ...(nodePathNote ? {nodePathNote} : {}),
    ...(platform === 'linux' ? {lingerHint: 'To keep the service running after logout, run: loginctl enable-linger $USER'} : {}),
  };
}

export async function serviceStatus({
  target = 'both',
  platform = process.platform,
  home = homedir(),
  execImpl = execFileAsync,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
  const targets = resolveTargets(target);
  const services = [];
  for (const each of targets) {
    const spec = TARGET_SPECS[each];
    const file = serviceFilePath(each, {platform, home});
    const installed = existsSync(file);
    let running = false;
    if (installed) {
      try {
        if (platform === 'darwin' && uid != null) {
          await execImpl('launchctl', ['print', `gui/${uid}/${spec.macLabel}`]);
          running = true;
        } else if (platform === 'linux') {
          const {stdout} = await execImpl('systemctl', ['--user', 'is-active', spec.linuxUnit]);
          running = stdout.trim() === 'active';
        }
      } catch {
        running = false;
      }
    }
    services.push({target: each, file, installed, running});
  }
  return {platform, services};
}

export async function uninstallServices({
  target = 'watch',
  platform = process.platform,
  home = homedir(),
  execImpl = execFileAsync,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
  const targets = resolveTargets(target);
  const services = [];
  for (const each of targets) {
    const spec = TARGET_SPECS[each];
    const file = serviceFilePath(each, {platform, home});
    const existed = existsSync(file);
    try {
      if (platform === 'darwin' && uid != null) {
        await execImpl('launchctl', ['bootout', `gui/${uid}`, file]).catch(() => {});
      } else if (platform === 'linux') {
        await execImpl('systemctl', ['--user', 'disable', '--now', spec.linuxUnit]).catch(() => {});
      }
    } catch { /* ignore */ }
    if (existed) await rm(file, {force: true});
    if (platform === 'linux') await execImpl('systemctl', ['--user', 'daemon-reload']).catch(() => {});
    services.push({target: each, file, removed: existed});
  }
  return {platform, services};
}
