import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../bin/couriermcp.mjs');

export function buildHostSnippet(host, {
  nodePath = process.execPath,
  binPath = BIN_PATH,
  wslDistro = 'Ubuntu',
  wslNodePath = '/usr/bin/node',
  wslBinPath = binPath,
} = {}) {
  const id = String(host || '').toLowerCase();
  if (id === 'wsl' || id === 'windows-wsl') {
    return {
      format: 'json',
      entry: {
        mcpServers: {
          couriermcp: {
            command: 'wsl.exe',
            args: [
              '-d',
              wslDistro,
              '--exec',
              wslNodePath,
              wslBinPath,
              'mcp',
            ],
          },
        },
      },
      npxEntry: {
        mcpServers: {
          couriermcp: {
            command: 'wsl.exe',
            args: [
              '-d',
              wslDistro,
              '--exec',
              'npx',
              '-y',
              '@couriermcp/client',
              'mcp',
            ],
          },
        },
      },
    };
  }
  if (id === 'claude' || id === 'antigravity' || id === 'cursor') {
    return {
      format: 'json',
      entry: {
        mcpServers: {
          couriermcp: {
            command: nodePath,
            args: [binPath, 'mcp'],
          },
        },
      },
    };
  }
  if (id === 'gemini' || id === 'gemini-cli') {
    return {
      format: 'json',
      entry: {
        mcpServers: {
          couriermcp: {
            command: nodePath,
            args: [binPath, 'mcp'],
          },
        },
      },
      cliCommand: `gemini mcp add -s user couriermcp ${JSON.stringify(nodePath)} -- ${JSON.stringify(binPath)} mcp`,
      remoteUrl: 'https://api.couriermcp.com/mcp',
    };
  }
  if (id === 'muse') {
    return {
      format: 'json',
      entry: {
        schema_version: 1,
        mcp_servers: {
          couriermcp: {
            transport: 'stdio',
            command: nodePath,
            args: [binPath, 'mcp'],
            enabled: true,
            mode: 'optional',
          },
        },
      },
    };
  }
  if (id === 'codex') {
    return {
      format: 'toml',
      text: `[mcp_servers.couriermcp]\ncommand = "${nodePath}"\nargs = ["${binPath}", "mcp"]\n`,
    };
  }
  if (id === 'hermes' || id === 'hermes-agent') {
    return {
      format: 'yaml',
      text: `mcp_servers:\n  couriermcp:\n    command: ${JSON.stringify(nodePath)}\n    args:\n      - ${JSON.stringify(binPath)}\n      - "mcp"\n    enabled: true\n`,
      cliCommand: `hermes mcp add couriermcp --command ${JSON.stringify(nodePath)} --args ${JSON.stringify(binPath)} mcp`,
      remoteSnippet: `mcp_servers:\n  couriermcp:\n    url: "https://api.couriermcp.com/mcp"\n    headers:\n      Authorization: "Bearer \${env:COURIERMCP_AGENT_TOKEN}"\n`,
    };
  }
  if (id === 'grokbot' || id === 'grok-bot') {
    return {
      format: 'json',
      note: 'Import grok-bot-template.json in Grok Bot and register Streamable HTTP MCP endpoint http://127.0.0.1:3781/mcp with Authorization: Bearer <localApiBearerToken> from ~/.couriermcp/config.json.',
      mcpServer: {
        name: 'couriermcp',
        transport: 'streamable-http',
        url: 'http://127.0.0.1:3781/mcp',
        headers: {
          Authorization: 'Bearer <localApiBearerToken from ~/.couriermcp/config.json>',
        },
      },
      templateUrl: 'https://couriermcp.com/assets/grok-bot-template.json',
    };
  }
  if (id === 'rest' || id === 'desk') {
    return {
      format: 'text',
      text: id === 'rest'
        ? `Start loopback REST + MCP server: ${nodePath} "${binPath}" serve`
        : `Start Web Order Helper (IG/WhatsApp): ${nodePath} "${binPath}" desk`,
    };
  }
  throw new Error(`unsupported_host:${host}`);
}

export const museSettingsPath = (home = homedir()) => join(home, '.config', 'muse', 'settings.json');
export const hermesConfigPath = (home = homedir()) => join(home, '.hermes', 'config.yaml');
export const geminiSettingsPath = (home = homedir()) => join(home, '.gemini', 'settings.json');

/**
 * Adds the local stdio server to Hermes Agent (~/.hermes/config.yaml).
 * Never overwrites an existing couriermcp entry and backs up before writing.
 */
export async function installHermesConfig({dryRun = false, home = homedir(), nodePath, binPath, now = () => Date.now()} = {}) {
  const target = hermesConfigPath(home);
  const resolvedNode = nodePath || process.execPath;
  const resolvedBin = binPath || BIN_PATH;
  const block = [
    '  couriermcp:',
    `    command: ${JSON.stringify(resolvedNode)}`,
    '    args:',
    `      - ${JSON.stringify(resolvedBin)}`,
    '      - "mcp"',
    '    enabled: true',
  ].join('\n');
  let raw = null;
  try {
    raw = await readFile(target, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (raw != null && /^\s{2}couriermcp:\s*(?:#.*)?$/m.test(raw)) {
    return {host: 'hermes', target, updated: false, reason: 'already_configured'};
  }
  let next;
  if (raw == null || !raw.trim()) {
    next = `mcp_servers:\n${block}\n`;
  } else if (/^mcp_servers:\s*(?:#.*)?$/m.test(raw)) {
    next = raw.replace(/^mcp_servers:\s*(?:#.*)?$/m, match => `${match}\n${block}`);
    if (!next.endsWith('\n')) next += '\n';
  } else {
    const sep = raw.endsWith('\n') ? '\n' : '\n\n';
    next = `${raw}${sep}mcp_servers:\n${block}\n`;
  }
  if (dryRun) return {host: 'hermes', target, dryRun: true, wouldWrite: next};
  await mkdir(dirname(target), {recursive: true});
  let backup = null;
  if (raw != null) {
    backup = `${target}.bak.${now()}`;
    await copyFile(target, backup);
  }
  await writeFile(target, next, 'utf8');
  return {host: 'hermes', target, updated: true, backup};
}

/**
 * Adds the local stdio server to Muse Code CLI settings. Existing entries are
 * never overwritten and an unparseable file is left untouched.
 */
export async function installMuseConfig({dryRun = false, home = homedir(), nodePath, binPath, now = () => Date.now()} = {}) {
  const target = museSettingsPath(home);
  const entry = buildHostSnippet('muse', {...(nodePath ? {nodePath} : {}), ...(binPath ? {binPath} : {})}).entry.mcp_servers.couriermcp;
  let raw = null;
  try {
    raw = await readFile(target, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  let current = {};
  if (raw != null && raw.trim()) {
    try {
      current = JSON.parse(raw);
    } catch {
      throw Object.assign(new Error(`${target} is not valid JSON; fix it by hand, then rerun.`), {code: 'invalid_host_config'});
    }
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw Object.assign(new Error(`${target} must contain a JSON object.`), {code: 'invalid_host_config'});
    }
    if (current.mcp_servers != null && (typeof current.mcp_servers !== 'object' || Array.isArray(current.mcp_servers))) {
      throw Object.assign(new Error(`${target}: mcp_servers must be an object.`), {code: 'invalid_host_config'});
    }
  }
  if (current.mcp_servers?.couriermcp) return {host: 'muse', target, updated: false, reason: 'already_configured'};
  const next = {
    schema_version: current.schema_version ?? 1,
    ...current,
    mcp_servers: {...(current.mcp_servers || {}), couriermcp: entry},
  };
  if (dryRun) return {host: 'muse', target, dryRun: true, wouldWrite: next};
  await mkdir(dirname(target), {recursive: true});
  let backup = null;
  if (raw != null) {
    backup = `${target}.bak.${now()}`;
    await copyFile(target, backup);
  }
  await writeFile(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return {host: 'muse', target, updated: true, backup};
}

/**
 * Adds the local stdio server to Gemini CLI settings (~/.gemini/settings.json).
 * Existing entries are never overwritten and an unparseable file is left untouched.
 */
export async function installGeminiConfig({dryRun = false, home = homedir(), nodePath, binPath, now = () => Date.now()} = {}) {
  const target = geminiSettingsPath(home);
  const entry = buildHostSnippet('gemini', {...(nodePath ? {nodePath} : {}), ...(binPath ? {binPath} : {})}).entry.mcpServers.couriermcp;
  let raw = null;
  try {
    raw = await readFile(target, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  let current = {};
  if (raw != null && raw.trim()) {
    try {
      current = JSON.parse(raw);
    } catch {
      throw Object.assign(new Error(`${target} is not valid JSON; fix it by hand, then rerun.`), {code: 'invalid_host_config'});
    }
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw Object.assign(new Error(`${target} must contain a JSON object.`), {code: 'invalid_host_config'});
    }
    if (current.mcpServers != null && (typeof current.mcpServers !== 'object' || Array.isArray(current.mcpServers))) {
      throw Object.assign(new Error(`${target}: mcpServers must be an object.`), {code: 'invalid_host_config'});
    }
  }
  if (current.mcpServers?.couriermcp) return {host: 'gemini', target, updated: false, reason: 'already_configured'};
  const next = {
    ...current,
    mcpServers: {...(current.mcpServers || {}), couriermcp: entry},
  };
  if (dryRun) return {host: 'gemini', target, dryRun: true, wouldWrite: next};
  await mkdir(dirname(target), {recursive: true});
  let backup = null;
  if (raw != null) {
    backup = `${target}.bak.${now()}`;
    await copyFile(target, backup);
  }
  await writeFile(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return {host: 'gemini', target, updated: true, backup};
}

export async function installHostConfig(host, {dryRun = false, home, now = () => Date.now()} = {}) {
  const id = String(host || '').toLowerCase();
  if (id === 'muse') return installMuseConfig({dryRun, ...(home ? {home} : {}), now});
  if (id === 'hermes' || id === 'hermes-agent') return installHermesConfig({dryRun, ...(home ? {home} : {}), now});
  if (id === 'gemini' || id === 'gemini-cli') return installGeminiConfig({dryRun, ...(home ? {home} : {}), now});
  const snippet = buildHostSnippet(id);

  if (id === 'claude' && (process.platform === 'darwin' || home)) {
    const target = join(home || homedir(), 'Library/Application Support/Claude/claude_desktop_config.json');
    let raw = null;
    try {
      raw = await readFile(target, 'utf8');
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    let current = {};
    if (raw != null && raw.trim()) {
      try {
        current = JSON.parse(raw);
      } catch {
        throw Object.assign(new Error(`${target} is not valid JSON; fix it by hand, then rerun.`), {code: 'invalid_host_config'});
      }
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        throw Object.assign(new Error(`${target} must contain a JSON object.`), {code: 'invalid_host_config'});
      }
      if (current.mcpServers != null && (typeof current.mcpServers !== 'object' || Array.isArray(current.mcpServers))) {
        throw Object.assign(new Error(`${target}: mcpServers must be an object.`), {code: 'invalid_host_config'});
      }
    }
    if (dryRun) return {host: id, target, dryRun: true, snippet};
    await mkdir(dirname(target), {recursive: true});
    let backup = null;
    if (raw != null) {
      backup = `${target}.bak.${now()}`;
      await copyFile(target, backup);
    }
    const next = {
      ...current,
      mcpServers: {...(current.mcpServers || {}), ...snippet.entry.mcpServers},
    };
    await writeFile(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return {host: id, target, updated: true, backup};
  }

  return {host: id, updated: false, snippet};
}
