import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {initConfig} from '../src/core/config-store.mjs';
import * as E from '../src/core/e2ee.mjs';
import {createAgentLink, createAgentToken, listAgents, parseScopesArg, revokeAgent, revokeAllAgents} from '../src/core/agents.mjs';
import {RelayWatcher} from '../src/core/watch.mjs';
import {geminiSettingsPath, hermesConfigPath, installGeminiConfig, installHermesConfig, installHostConfig, installMuseConfig, museSettingsPath} from '../src/setup/host-setup.mjs';
import {RID, RecordingPrinter, makeShop} from './relay-fakes.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'couriermcp.mjs');
const run = promisify(execFile);

async function watcherShop() {
  const shop = await makeShop();
  const watcher = await new RelayWatcher({dataDir: shop.dataDir, engine: shop.engine, printer: new RecordingPrinter(), useWebSocket: false}).init();
  return {...shop, watcher};
}

test('scope parsing', () => {
  assert.equal(parseScopesArg(undefined), null);
  assert.deepEqual(parseScopesArg('mcp:draft, mcp:read'), ['mcp:read', 'mcp:draft']);
  assert.throws(() => parseScopesArg('mcp:admin'), {code: 'validation_error'});
});

test('agent link/token/list/revoke speak the /v1/relay/agents wire format; token secret never uploaded', async () => {
  const ctx = await watcherShop();
  try {
    const link = await createAgentLink({watcher: ctx.watcher, label: 'Meta Muse\n', scopes: ['mcp:read', 'mcp:draft']});
    assert.equal(link.pairingCode, 'ABCD-EFGH');
    const codeOp = ctx.relay.agentOps.at(-1);
    assert.deepEqual(codeOp, {v: 1, pcInstanceId: ctx.watcher.keys.pcInstanceId, op: 'create_code', agent: {label: 'Meta Muse', scopes: ['mcp:read', 'mcp:draft']}});

    const {token, mcpUrl} = await createAgentToken({watcher: ctx.watcher, label: 'Script'});
    assert.equal(mcpUrl, 'https://api.example.test/mcp');
    const match = token.match(/^cmcp_mcp_([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{11})\.([A-Za-z0-9_-]{43})$/);
    assert.ok(match, token);
    assert.equal(match[1], RID);
    const staticOp = ctx.relay.agentOps.at(-1);
    assert.equal(staticOp.op, 'create_static');
    assert.equal(staticOp.agent.agentId, match[2]);
    assert.equal(staticOp.agent.tokenHashB64u, await E.sha256B64u(match[3]));
    assert.equal(JSON.stringify(ctx.relay.calls).includes(match[3]), false, 'only the hash leaves the PC');

    assert.equal((await listAgents({watcher: ctx.watcher})).length, 1);
    await revokeAgent({watcher: ctx.watcher, agentId: 'AgentAgent1'});
    assert.deepEqual(ctx.relay.agentOps.at(-1).agent, {agentId: 'AgentAgent1'});
    await assert.rejects(revokeAgent({watcher: ctx.watcher, agentId: 'nope'}), {code: 'validation_error'});
    await revokeAllAgents({watcher: ctx.watcher});
    assert.equal(ctx.relay.agentOps.at(-1).op, 'revoke_all');
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('CLI refuses to show AI connection codes or tokens without an interactive terminal', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-cli-'));
  try {
    await initConfig(dataDir, {apiUrl: 'http://127.0.0.1:9'});
    for (const sub of ['link', 'token']) {
      const res = await run(process.execPath, [BIN, 'agent', sub, '--data-dir', dataDir]).catch(err => err);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /agent_secret_requires_tty/);
    }
    const unknown = await run(process.execPath, [BIN, 'agent', 'frobnicate', '--data-dir', dataDir]).catch(err => err);
    assert.match(unknown.stderr, /validation_error/);
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
});

test('setup --host muse merges into ~/.config/muse/settings.json without overwriting', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cmcp-home-'));
  try {
    const target = museSettingsPath(home);
    const dry = await installMuseConfig({home, dryRun: true});
    assert.equal(dry.dryRun, true);
    await assert.rejects(readFile(target), {code: 'ENOENT'});

    const created = await installMuseConfig({home, nodePath: '/usr/bin/node', binPath: '/opt/couriermcp.mjs'});
    assert.deepEqual([created.updated, created.backup], [true, null]);
    const written = JSON.parse(await readFile(target, 'utf8'));
    assert.equal(written.schema_version, 1);
    assert.deepEqual(written.mcp_servers.couriermcp, {
      transport: 'stdio', command: '/usr/bin/node', args: ['/opt/couriermcp.mjs', 'mcp'], enabled: true, mode: 'optional',
    });

    await writeFile(target, JSON.stringify({schema_version: 1, theme: 'dark', mcp_servers: {other: {transport: 'stdio', command: 'x'}}}));
    const merged = await installHostConfig('muse', {home});
    assert.equal(merged.updated, true);
    const after = JSON.parse(await readFile(target, 'utf8'));
    assert.equal(after.schema_version, 1);
    assert.equal(after.theme, 'dark');
    assert.deepEqual(Object.keys(after.mcp_servers).sort(), ['couriermcp', 'other']);
    assert.ok((await readdir(dirname(target))).some(f => f.startsWith('settings.json.bak.')));

    after.mcp_servers.couriermcp = {transport: 'stdio', command: 'custom'};
    await writeFile(target, JSON.stringify(after));
    const kept = await installMuseConfig({home});
    assert.deepEqual([kept.updated, kept.reason], [false, 'already_configured']);
    assert.equal(JSON.parse(await readFile(target, 'utf8')).mcp_servers.couriermcp.command, 'custom');

    await writeFile(target, '{ not json');
    await assert.rejects(installMuseConfig({home}), {code: 'invalid_host_config'});
    assert.equal(await readFile(target, 'utf8'), '{ not json', 'invalid file left untouched');
  } finally {
    await rm(home, {recursive: true, force: true});
  }
});

test('CLI setup --host muse honours HOME and --dry-run', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cmcp-home-'));
  try {
    await mkdir(join(home, '.config', 'muse'), {recursive: true});
    const {stdout} = await run(process.execPath, [BIN, 'setup', '--host', 'muse', '--dry-run'], {env: {...process.env, HOME: home, USERPROFILE: home}});
    const out = JSON.parse(stdout);
    assert.equal(out.dryRun, true);
    assert.equal(out.target, museSettingsPath(home));
  } finally {
    await rm(home, {recursive: true, force: true});
  }
});

test('setup --host hermes merges into ~/.hermes/config.yaml without overwriting', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cmcp-hermes-'));
  try {
    const target = hermesConfigPath(home);
    const dry = await installHermesConfig({home, dryRun: true});
    assert.equal(dry.dryRun, true);
    await assert.rejects(readFile(target), {code: 'ENOENT'});

    const created = await installHermesConfig({home, nodePath: '/usr/bin/node', binPath: '/opt/couriermcp.mjs'});
    assert.deepEqual([created.updated, created.backup], [true, null]);
    const yaml1 = await readFile(target, 'utf8');
    assert.match(yaml1, /^mcp_servers:\n  couriermcp:/m);
    assert.match(yaml1, /command: "\/usr\/bin\/node"/);

    await writeFile(target, 'model: default\nmcp_servers:\n  filesystem:\n    command: "npx"\n');
    const merged = await installHostConfig('hermes', {home});
    assert.equal(merged.updated, true);
    const yaml2 = await readFile(target, 'utf8');
    assert.match(yaml2, /filesystem:/);
    assert.match(yaml2, /couriermcp:/);
    assert.ok((await readdir(dirname(target))).some(f => f.startsWith('config.yaml.bak.')));

    const kept = await installHermesConfig({home});
    assert.deepEqual([kept.updated, kept.reason], [false, 'already_configured']);
  } finally {
    await rm(home, {recursive: true, force: true});
  }
});

test('setup --host gemini merges into ~/.gemini/settings.json without overwriting', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cmcp-gemini-'));
  try {
    const target = geminiSettingsPath(home);
    const dry = await installGeminiConfig({home, dryRun: true});
    assert.equal(dry.dryRun, true);
    await assert.rejects(readFile(target), {code: 'ENOENT'});

    const created = await installGeminiConfig({home, nodePath: '/usr/bin/node', binPath: '/opt/couriermcp.mjs'});
    assert.deepEqual([created.updated, created.backup], [true, null]);
    const written = JSON.parse(await readFile(target, 'utf8'));
    assert.deepEqual(written.mcpServers.couriermcp, {
      command: '/usr/bin/node',
      args: ['/opt/couriermcp.mjs', 'mcp'],
    });

    await writeFile(target, JSON.stringify({theme: 'Default', mcpServers: {exa: {httpUrl: 'https://mcp.exa.ai/mcp'}}}));
    const merged = await installHostConfig('gemini-cli', {home});
    assert.equal(merged.updated, true);
    const after = JSON.parse(await readFile(target, 'utf8'));
    assert.equal(after.theme, 'Default');
    assert.deepEqual(Object.keys(after.mcpServers).sort(), ['couriermcp', 'exa']);
    assert.ok((await readdir(dirname(target))).some(f => f.startsWith('settings.json.bak.')));

    after.mcpServers.couriermcp = {command: 'custom', args: ['mcp']};
    await writeFile(target, JSON.stringify(after));
    const kept = await installGeminiConfig({home});
    assert.deepEqual([kept.updated, kept.reason], [false, 'already_configured']);
    assert.equal(JSON.parse(await readFile(target, 'utf8')).mcpServers.couriermcp.command, 'custom');

    await writeFile(target, '{ not json');
    await assert.rejects(installGeminiConfig({home}), {code: 'invalid_host_config'});
    assert.equal(await readFile(target, 'utf8'), '{ not json', 'invalid file left untouched');

    await writeFile(target, '[]');
    await assert.rejects(installGeminiConfig({home}), {code: 'invalid_host_config'});
    await writeFile(target, JSON.stringify({mcpServers: []}));
    await assert.rejects(installGeminiConfig({home}), {code: 'invalid_host_config'});
    await writeFile(target, '{ not json');

    await assert.rejects(
      run(process.execPath, [BIN, 'setup', '--host', 'gemini', '--dry-run'], {env: {...process.env, HOME: home, USERPROFILE: home}}),
      {code: 1},
    );
    await writeFile(target, JSON.stringify({theme: 'Default'}));
    const cliOk = await run(process.execPath, [BIN, 'setup', '--host', 'gemini', '--dry-run'], {env: {...process.env, HOME: home, USERPROFILE: home}});
    const out = JSON.parse(cliOk.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.dryRun, true);
    assert.equal(out.target, target);
    assert.ok(out.wouldWrite.mcpServers.couriermcp);
  } finally {
    await rm(home, {recursive: true, force: true});
  }
});

test('CLI supports --version, setup --host hermes auto-merge, positional products add, and auth status', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cmcp-cli-qa-'));
  const dataDir = join(home, 'data');
  try {
    const ver = await run(process.execPath, [BIN, '--version']);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);

    const hermes = await run(process.execPath, [BIN, 'setup', '--host', 'hermes', '--dry-run'], {env: {...process.env, HOME: home}});
    const hermesOut = JSON.parse(hermes.stdout);
    assert.equal(hermesOut.ok, true);
    assert.equal(hermesOut.dryRun, true);
    assert.match(hermesOut.target, /\.hermes\/config\.yaml$/);
    assert.match(hermesOut.wouldWrite, /couriermcp:/);

    const prod = await run(process.execPath, [BIN, 'products', 'add', '手沖咖啡濾杯', '--weight-grams', '800', '--data-dir', dataDir]);
    const prodOut = JSON.parse(prod.stdout);
    assert.equal(prodOut.ok, true);
    assert.equal(prodOut.catalog.items[0].name, '手沖咖啡濾杯');
    assert.equal(prodOut.catalog.items[0].weightGrams, 800);

    const auth = await run(process.execPath, [BIN, 'auth', 'status', '--data-dir', dataDir]);
    const authOut = JSON.parse(auth.stdout);
    assert.equal(authOut.ok, true);
    assert.ok(authOut.channels && 'sf.app' in authOut.channels && 'jd.app' in authOut.channels);
  } finally {
    await rm(home, {recursive: true, force: true});
  }
});
