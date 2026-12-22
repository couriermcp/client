#!/usr/bin/env node
import {resolve} from 'node:path';
import {CLIENT_VERSION, initConfig, loadConfig, publicConfigView} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {defaultDataDir} from '../src/core/paths.mjs';
import {startDeviceLogin, pollDeviceLogin} from '../src/auth/device-auth.mjs';
import {runMcpStdio} from '../src/adapters/mcp/protocol.mjs';
import {startLocalApiServer} from '../src/adapters/rest/server.mjs';
import {startLocalDeskServer} from '../src/adapters/desk/server.mjs';
import {runDoctor} from '../src/setup/doctor.mjs';
import {buildHostSnippet, installHostConfig} from '../src/setup/host-setup.mjs';
import {installServices, serviceStatus, uninstallServices} from '../src/setup/service.mjs';
import {runClientUpdate} from '../src/setup/update.mjs';
import {inspectLocalRetention, purgeLocalPii} from '../src/core/privacy.mjs';
import {RelayWatcher, createPairing, listPhones, revokePhones} from '../src/core/watch.mjs';
import {renderQrTerminal} from '../src/core/qr.mjs';
import {createAgentLink, createAgentToken, listAgents, parseScopesArg, revokeAgent, revokeAllAgents} from '../src/core/agents.mjs';

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (k === 'allowed-host') {
        if (!Array.isArray(flags[k])) flags[k] = [];
        if (next && !next.startsWith('--')) {
          flags[k].push(next);
          i++;
        }
      } else if (!next || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return {cmd: pos[0] || 'help', rest: pos.slice(1), flags};
}

function parseAllowedHosts(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return list.flatMap(entry => String(entry).split(',')).map(s => s.trim()).filter(Boolean);
}

async function shutdownEngineActions(engine) {
  try {
    if (typeof engine?.shutdown === 'function') {
      await engine.shutdown();
      return;
    }
    if (typeof engine?.actionManager?.shutdown === 'function') {
      await engine.actionManager.shutdown();
      return;
    }
    if (typeof engine?._actions?.shutdown === 'function') {
      await engine._actions.shutdown();
    }
  } catch {}
}

function logLine(event, fields = {}) {
  console.error(JSON.stringify({at: new Date().toISOString(), event, ...fields}));
}

// Pairing links carry a phone secret: show them only to a human at an interactive terminal.
function canShowPairingSecret(flags) {
  return !flags.json && Boolean(process.stdout.isTTY);
}

async function pairCommand({dataDir, flags}) {
  const config = await loadConfig(dataDir);
  if (!config.apiKey) throw Object.assign(new Error('Run `couriermcp login` first.'), {code: 'invalid_key'});
  const engine = new CourierEngine({dataDir, config});
  const watcher = await new RelayWatcher({dataDir, engine}).init();

  if (flags.list) {
    console.log(JSON.stringify({ok: true, phones: await listPhones({watcher})}, null, 2));
    return;
  }
  if (flags.revoke) {
    await revokePhones({watcher, phoneId: String(flags.revoke)});
    console.log(JSON.stringify({ok: true, revoked: String(flags.revoke)}, null, 2));
    return;
  }
  if (!canShowPairingSecret(flags)) {
    throw Object.assign(new Error('Pairing QR codes are only shown in an interactive terminal (never with --json, pipes or MCP). Run `couriermcp pair` yourself in a terminal window.'), {code: 'pairing_requires_tty'});
  }
  if (flags.rotate) {
    await revokePhones({watcher});
    console.error('All previously paired phones were revoked.');
  }
  const label = typeof flags.label === 'string' ? flags.label : null;
  const {url, expiresAt, phoneId} = await createPairing({watcher, label, webUrl: typeof flags['web-url'] === 'string' ? flags['web-url'] : undefined});
  console.log(renderQrTerminal(url));
  console.log(`\nScan with your phone camera (single use, expires ${new Date(expiresAt).toLocaleTimeString()}).`);
  console.log('Keep this screen private. Do not paste this link into chats or AI assistants.');
  console.log(`\n${url}\n\nphone: ${phoneId}`);
}

async function agentCommand({dataDir, rest, flags}) {
  const sub = rest[0] || 'list';
  if (!['link', 'token', 'list', 'revoke', 'revoke-all'].includes(sub)) {
    throw Object.assign(new Error(`Unknown agent subcommand: ${sub}`), {code: 'validation_error'});
  }
  if ((sub === 'link' || sub === 'token') && !canShowPairingSecret(flags)) {
    throw Object.assign(new Error('AI connection codes and tokens are only shown in an interactive terminal (never with --json, pipes or MCP). Run `couriermcp agent ' + sub + '` yourself in a terminal window.'), {code: 'agent_secret_requires_tty'});
  }
  const config = await loadConfig(dataDir);
  if (!config.apiKey) throw Object.assign(new Error('Run `couriermcp login` first.'), {code: 'invalid_key'});
  const engine = new CourierEngine({dataDir, config});
  const watcher = await new RelayWatcher({dataDir, engine}).init();
  const label = typeof flags.label === 'string' ? flags.label : null;

  if (sub === 'list') {
    console.log(JSON.stringify({ok: true, agents: await listAgents({watcher})}, null, 2));
    return;
  }
  if (sub === 'revoke') {
    const agents = await revokeAgent({watcher, agentId: rest[1]});
    console.log(JSON.stringify({ok: true, revoked: rest[1], agents}, null, 2));
    return;
  }
  if (sub === 'revoke-all') {
    const agents = await revokeAllAgents({watcher});
    console.log(JSON.stringify({ok: true, revokedAll: true, agents}, null, 2));
    return;
  }
  const scopes = parseScopesArg(flags.scopes);
  if (sub === 'link') {
    const {pairingCode, expiresAt, mcpUrl, agent} = await createAgentLink({watcher, label, scopes});
    console.log(`\nMCP server URL (add as a custom connector in your AI app):\n  ${mcpUrl}\n`);
    console.log(`When the CourierMCP page asks for a connection code, type:\n\n    ${pairingCode}\n`);
    console.log(`Single use, expires ${new Date(expiresAt).toLocaleTimeString()}. Scopes: ${agent.scopes.join(' ')}`);
    console.log('Only type this code on a couriermcp.com page you opened from your own AI app. Never send it in chats or to anyone asking for it.');
    console.log(`agent: ${agent.agentId}  (revoke: couriermcp agent revoke ${agent.agentId})`);
    return;
  }
  const {token, mcpUrl, agent} = await createAgentToken({watcher, label, scopes});
  console.log(`\nMCP server URL:\n  ${mcpUrl}\n\nAuthorization header (shown once, store it in your AI tool's secret settings):\n\n  Bearer ${token}\n`);
  console.log(`Scopes: ${agent.scopes.join(' ')}. Anyone with this token can use these scopes until you revoke it.`);
  console.log(`agent: ${agent.agentId}  (revoke: couriermcp agent revoke ${agent.agentId})`);
}

async function watchCommand({dataDir, flags}) {
  const config = await loadConfig(dataDir);
  if (!config.apiKey) throw Object.assign(new Error('Run `couriermcp login` first.'), {code: 'invalid_key'});
  const engine = new CourierEngine({dataDir});
  const watcher = new RelayWatcher({
    dataDir,
    engine,
    intervalMs: Math.max(1000, Number(flags.interval) || 3000),
    useWebSocket: !flags['no-ws'],
    replaceKey: Boolean(flags['replace-key']),
    logger: logLine,
  });
  await watcher.start();
  logLine('watch_started', {approvalMode: config.approvalMode});
  let stopping = false;
  const shutdown = async signal => {
    if (stopping) return;
    stopping = true;
    logLine('watch_stopping', {signal});
    await watcher.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function productsCommand({dataDir, rest, flags}) {
  const engine = new CourierEngine({dataDir});
  const sub = rest[0] || 'list';
  let catalog;
  if (sub === 'list') {
    catalog = await engine.products.list();
  } else if (sub === 'add') {
    const name = typeof flags.name === 'string' ? flags.name : rest[1];
    if (typeof name !== 'string' || !name.trim()) {
      throw Object.assign(new Error('Product name is required (usage: couriermcp products add "<name>" --weight-grams 800).'), {code: 'validation_error'});
    }
    catalog = await engine.products.add({
      name: name.trim(),
      weightGrams: flags['weight-grams'] != null ? Number(flags['weight-grams']) : undefined,
      defaultWeightKg: flags['weight-kg'] != null ? Number(flags['weight-kg']) : undefined,
      priceHkd: flags.price != null ? Number(flags.price) : undefined,
      sku: typeof flags.sku === 'string' ? flags.sku : undefined,
    });
  } else if (sub === 'remove') {
    if (!rest[1]) throw Object.assign(new Error('Usage: couriermcp products remove <id>'), {code: 'validation_error'});
    catalog = await engine.products.remove(rest[1]);
  } else {
    throw Object.assign(new Error(`Unknown products subcommand: ${sub}`), {code: 'validation_error'});
  }
  console.log(JSON.stringify({ok: true, catalog}, null, 2));
}

const AUTH_SHORTHANDS = {
  sf: 'sf.app',
  'sf.app': 'sf.app',
  'sf.website': 'sf.website',
  jd: 'jd.app',
  'jd.app': 'jd.app',
  'jd.web_send': 'jd.web_send',
  'jd.portal': 'jd.portal',
};

async function authCommand({dataDir, rest, flags}) {
  const sub = String(rest[0] || 'status').toLowerCase();
  const engine = new CourierEngine({dataDir});

  if (sub === 'status') {
    const ch = typeof flags.channel === 'string' ? AUTH_SHORTHANDS[flags.channel.toLowerCase()] || flags.channel : null;
    console.log(JSON.stringify({ok: true, ...(await engine.authStatus({channel: ch}))}, null, 2));
    return;
  }

  if (sub === 'renew') {
    const rawTarget = rest[1] ? String(rest[1]).toLowerCase() : 'all';
    const target = rawTarget === 'jd.monthly_check' ? 'jd.monthly_check' : (AUTH_SHORTHANDS[rawTarget] || rest[1] || 'all');
    const out = typeof engine.authRenew === 'function'
      ? await engine.authRenew({channel: target})
      : await engine.renewAuth(target);
    console.log(JSON.stringify({ok: true, ...out}, null, 2));
    return;
  }

  const channel = AUTH_SHORTHANDS[sub];
  if (!channel) {
    throw Object.assign(
      new Error(`Unknown auth target: ${sub}. Use sf, sf.website, jd, jd.web_send, jd.portal, status, or renew.`),
      {code: 'validation_error'},
    );
  }

  const started = await engine.authLogin({
    channel,
    force: Boolean(flags.force),
    tunnel: flags['no-tunnel'] ? false : true,
  });

  if (started.desktopUrl) console.error(`Open locally to sign in (${channel}): ${started.desktopUrl}`);
  let printedMobileUrl = null;
  if (started.mobileUrl) {
    console.error(`External / mobile tunnel URL: ${started.mobileUrl}`);
    printedMobileUrl = started.mobileUrl;
  }
  if (started.message) console.error(started.message);

  const terminal = new Set(['completed', 'verify_pending', 'expired', 'cancelled', 'failed']);
  if (flags['no-poll'] || !started.actionId || terminal.has(started.status)) {
    console.log(JSON.stringify({ok: started.status === 'completed' || !started.actionId, ...started}, null, 2));
    return;
  }

  const onSig = async () => {
    try { await engine.actionCancel({actionId: started.actionId}); } catch {}
    process.exit(130);
  };
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  let cur = started;
  let lastMsg = started.message || '';
  try {
    while (!terminal.has(cur.status)) {
      cur = await engine.actionPoll({actionId: started.actionId, waitSec: 15});
      if (cur.mobileUrl && cur.mobileUrl !== printedMobileUrl) {
        console.error(`External / mobile tunnel URL: ${cur.mobileUrl}`);
        printedMobileUrl = cur.mobileUrl;
      }
      if (cur.message && cur.message !== lastMsg) {
        console.error(cur.message);
        lastMsg = cur.message;
      }
    }
  } finally {
    process.removeListener('SIGINT', onSig);
    process.removeListener('SIGTERM', onSig);
  }
  console.log(JSON.stringify({ok: cur.status === 'completed', ...cur}, null, 2));
  if (cur.status !== 'completed') process.exitCode = 1;
  // Give the browser tab a brief window to refresh and render the final green "All Set" / error card before the CLI exits.
  if (started.desktopUrl && (cur.status === 'completed' || cur.status === 'failed')) {
    await new Promise(resolve => setTimeout(resolve, 2200));
  }
}

async function draftCommand({dataDir, flags}) {
  const engine = new CourierEngine({dataDir});
  const carrier = String(flags.carrier || '').toLowerCase();
  if (carrier !== 'sf' && carrier !== 'jd') {
    throw Object.assign(new Error('Usage: couriermcp draft --carrier sf|jd --to-name NAME --to-phone PHONE (--to-address ADDR | --to-point CODE) [--pay sender|receiver|monthly|cash] [--weight KG] [--cargo NAME] [--reference REF]'), {code: 'validation_error'});
  }
  const items = typeof flags.items === 'string'
    ? flags.items.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;
  const toPoint = typeof flags['to-point'] === 'string'
    ? flags['to-point'].trim()
    : typeof flags['pickup-point'] === 'string'
      ? flags['pickup-point'].trim()
      : '';
  const input = {
    carrier,
    ...(flags.pay ? {payMethod: String(flags.pay)} : {}),
    ...(flags.reference ? {reference: String(flags.reference)} : {}),
    ...(flags.weight != null ? {weightKg: Number(flags.weight)} : {}),
    ...(flags.cargo ? {cargoName: String(flags.cargo)} : {}),
    ...(flags.remark ? {remark: String(flags.remark)} : {}),
    ...(items ? {items} : {}),
    recipient: {
      name: String(flags['to-name'] || ''),
      phone: String(flags['to-phone'] || ''),
      address: String(flags['to-address'] || ''),
      ...(flags['to-district'] ? {district: String(flags['to-district'])} : {}),
      ...(toPoint ? {pickupPointCode: toPoint} : {}),
    },
  };
  const result = await engine.draftShipment(input, {source: 'cli'});
  console.log(JSON.stringify({ok: true, result}, null, 2));
}

async function sfPointsCommand({dataDir, rest, flags}) {
  const engine = new CourierEngine({dataDir});
  const sub = rest[0] === 'search' ? rest.slice(1) : rest;
  const query = typeof flags.query === 'string' ? flags.query : sub.join(' ').trim();
  const code = typeof flags.code === 'string' ? flags.code.trim() : '';
  const district = typeof flags.district === 'string' ? flags.district.trim() : '';
  const type = typeof flags.type === 'string' ? flags.type.trim() : 'all';
  const limit = flags.limit != null ? Number(flags.limit) : 10;
  const result = await engine.searchSfPoints({code, query, district, type, limit});
  console.log(JSON.stringify({ok: true, result}, null, 2));
}

async function commitCommand({dataDir, rest, flags}) {
  const draftId = typeof flags.draft === 'string' ? flags.draft : rest[0];
  if (!draftId) {
    throw Object.assign(new Error('Usage: couriermcp commit --draft <draftId>'), {code: 'validation_error'});
  }
  const engine = new CourierEngine({dataDir});
  const out = await engine.commitShipment({draftId, auto: false});
  console.log(JSON.stringify({ok: true, ...out}, null, 2));
}

async function trackCommand({dataDir, rest, flags}) {
  const waybillNo = String(flags.waybill || rest[0] || '').trim().toUpperCase();
  if (!waybillNo) {
    throw Object.assign(new Error('Usage: couriermcp track <waybillNo> [--carrier sf|jd]'), {code: 'validation_error'});
  }
  const carrier = String(flags.carrier || (waybillNo.startsWith('JD') ? 'jd' : 'sf')).toLowerCase();
  const engine = new CourierEngine({dataDir});
  const out = typeof engine.shipmentTrack === 'function'
    ? await engine.shipmentTrack({carrier, waybillNo})
    : await engine.trackShipment({carrier, waybillNo});
  console.log(JSON.stringify({ok: true, ...out}, null, 2));
}

async function cancelCommand({dataDir, rest, flags}) {
  const engine = new CourierEngine({dataDir});
  if (typeof flags.commit === 'string' && flags.commit.trim()) {
    const out = await engine.commitCancel({cancelPreviewId: flags.commit.trim()});
    console.log(JSON.stringify({ok: true, ...out}, null, 2));
    return;
  }
  const waybillNo = String(flags.waybill || rest[0] || '').trim().toUpperCase();
  if (!waybillNo) {
    throw Object.assign(new Error('Usage: couriermcp cancel <waybillNo> [--carrier sf|jd] [--reason TEXT]  |  couriermcp cancel --commit <cancelPreviewId>'), {code: 'validation_error'});
  }
  const carrier = String(flags.carrier || (waybillNo.startsWith('JD') ? 'jd' : 'sf')).toLowerCase();
  const preview = typeof engine.cancelPreview === 'function'
    ? await engine.cancelPreview({carrier, waybillNo, ...(flags.reason ? {reason: String(flags.reason)} : {})})
    : await engine.previewCancel({carrier, waybillNo, ...(flags.reason ? {reason: String(flags.reason)} : {})});
  console.log(JSON.stringify({
    ok: true,
    result: preview,
    next: `To confirm cancellation, run: couriermcp cancel --commit ${preview.cancelPreviewId}`,
  }, null, 2));
}

async function printCommand({dataDir, rest, flags}) {
  const waybillNo = String(flags.waybill || rest[0] || '').trim().toUpperCase();
  if (!waybillNo) {
    throw Object.assign(new Error('Usage: couriermcp print <waybillNo> [--carrier sf|jd] [--items "item1,item2"] [--preview-only] [--allow-reprint]'), {code: 'validation_error'});
  }
  const carrier = String(flags.carrier || (waybillNo.startsWith('JD') ? 'jd' : 'sf')).toLowerCase();
  const items = typeof flags.items === 'string' ? flags.items.split(',').map(s => s.trim()).filter(Boolean) : [];
  const engine = new CourierEngine({dataDir});
  const preview = await engine.labelPreview({
    carrier,
    waybillNo,
    items,
    includeThumbnail: false,
  });
  if (flags['preview-only']) {
    console.log(JSON.stringify({ok: true, result: preview}, null, 2));
    return;
  }
  const ackLines = flags['ack-truncated'] != null ? Number(flags['ack-truncated']) : null;
  const result = await engine.labelPrint({
    printPreviewId: preview.printPreviewId,
    acknowledgeTruncatedLines: Number.isInteger(ackLines) ? ackLines : null,
    allowReprint: Boolean(flags['allow-reprint']),
  });
  console.log(JSON.stringify({ok: true, result}, null, 2));
}

async function serviceCommand({dataDir, rest, flags}) {
  const sub = String(rest[0] || 'status').toLowerCase();
  const target = typeof flags.target === 'string' ? flags.target : (sub === 'status' ? 'both' : 'watch');
  if (sub === 'install') {
    const customDataDir = (flags['data-dir'] || process.env.COURIERMCP_HOME) ? resolve(dataDir) : null;
    const out = await installServices({
      target,
      dryRun: Boolean(flags['dry-run']),
      force: Boolean(flags.force),
      dataDir: customDataDir,
    });
    console.log(JSON.stringify({ok: true, ...out}, null, 2));
    return;
  }
  if (sub === 'status') {
    const out = await serviceStatus({target});
    console.log(JSON.stringify({ok: true, ...out}, null, 2));
    return;
  }
  if (sub === 'uninstall') {
    const out = await uninstallServices({target});
    console.log(JSON.stringify({ok: true, ...out}, null, 2));
    return;
  }
  throw Object.assign(new Error(`Unknown service subcommand: ${sub}. Use install, status, or uninstall.`), {code: 'validation_error'});
}

async function privacyCommand({dataDir, rest, flags}) {
  const sub = String(rest[0] || 'status').toLowerCase();
  const config = await loadConfig(dataDir);
  const days = flags.days != null ? Number(flags.days) : (config.retentionDays ?? 30);
  if (sub === 'status') {
    const report = await inspectLocalRetention(dataDir, {days});
    console.log(JSON.stringify({ok: true, ...report}, null, 2));
    return;
  }
  if (sub === 'purge') {
    const report = await purgeLocalPii(dataDir, {days, dryRun: Boolean(flags['dry-run'])});
    console.log(JSON.stringify({ok: true, ...report}, null, 2));
    return;
  }
  throw Object.assign(new Error(`Unknown privacy subcommand: ${sub}. Use status or purge.`), {code: 'validation_error'});
}

async function updateCommand({dataDir, flags}) {
  const result = await runClientUpdate({
    dataDir,
    to: typeof flags.to === 'string' ? flags.to : null,
    checkOnly: Boolean(flags.check),
    force: Boolean(flags.force),
  });
  console.log(JSON.stringify({ok: true, ...result}, null, 2));
}

async function main() {
  const {cmd, rest, flags} = parseArgs(process.argv.slice(2));
  const dataDir = flags['data-dir'] || defaultDataDir();

  if (cmd === 'version' || cmd === '-v' || (flags.version && cmd === 'help')) {
    console.log(CLIENT_VERSION);
    return;
  }

  if (cmd === 'init') {
    const overrides = {};
    if (flags['api-url']) overrides.apiUrl = flags['api-url'];
    const {config, configFile} = await initConfig(dataDir, overrides);
    console.log(JSON.stringify({ok: true, configFile, config: publicConfigView(config)}, null, 2));
    return;
  }

  if (cmd === 'doctor') {
    const report = await runDoctor({dataDir});
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === 'setup') {
    const host = flags.host || 'claude';
    const autoMerge = ['muse', 'hermes', 'gemini', 'gemini-cli'].includes(String(host).toLowerCase());
    const res = flags.write || autoMerge
      ? await installHostConfig(host, {dryRun: Boolean(flags['dry-run'])})
      : {host, snippet: buildHostSnippet(host)};
    console.log(JSON.stringify({ok: true, ...res}, null, 2));
    return;
  }

  if (cmd === 'login') {
    const config = await loadConfig(dataDir);
    const engine = new CourierEngine({dataDir, config});
    const wc = await engine.workerClient();
    if (config.apiKey && !flags.force) {
      // Allow re-login automatically if the existing key is rejected as invalid_key;
      // otherwise protect the shopId so paired phones & remote AI agents are not stranded.
      let keyInvalid = false;
      try {
        await wc.post('/v1/address/resolve-hk', {address: '觀塘區'});
      } catch (err) {
        if (err?.httpStatus === 401 || err?.code === 'invalid_key') keyInvalid = true;
      }
      if (!keyInvalid) {
        throw Object.assign(
          new Error('This machine already has an active CourierMCP key. Re-logging in creates a NEW shopId and strands any paired phones or remote AI agents. Pass --force only if you intentionally want a brand-new shop identity.'),
          {code: 'existing_api_key_present'},
        );
      }
    }
    const started = await startDeviceLogin({workerClient: wc});
    console.error(`Open in browser to authorize this shop key: ${started.verifyUrl}\nUser code: ${started.userCode}`);
    if (flags['no-poll']) {
      console.log(JSON.stringify({ok: true, ...started}, null, 2));
      return;
    }
    const done = await pollDeviceLogin({
      workerClient: wc,
      deviceCode: started.deviceCode,
      config,
      dataDir,
      intervalMs: Math.max(2000, Number(started.interval || 5) * 1000),
    });
    console.log(JSON.stringify({ok: true, ...done}, null, 2));
    return;
  }

  if (cmd === 'mcp') {
    const engine = new CourierEngine({dataDir});
    runMcpStdio(engine);
    return;
  }

  if (cmd === 'serve') {
    const config = await loadConfig(dataDir);
    const engine = new CourierEngine({dataDir, config});
    await engine.recoverInterruptedJobs?.();
    const allowedHosts = [
      ...(Array.isArray(config.http?.allowedHosts) ? config.http.allowedHosts : []),
      ...parseAllowedHosts(flags['allowed-host']),
    ];
    const api = await startLocalApiServer({
      engine,
      port: Number(flags.port || config.apiPort || 3781),
      bearerToken: config.localApiBearerToken,
      allowedHosts,
    });
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      await api.close().catch(() => {});
      await shutdownEngineActions(engine);
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    console.error(`CourierMCP Local REST + MCP listening on ${api.url} (loopback only, Bearer required)`);
    return;
  }

  if (cmd === 'desk') {
    const config = await loadConfig(dataDir);
    const engine = new CourierEngine({dataDir, config});
    const desk = await startLocalDeskServer({
      engine,
      port: Number(flags.port || config.deskPort || 3782),
    });
    console.error(`CourierMCP Web Order Helper listening on ${desk.url} (100% local chat parsing)`);
    return;
  }

  if (cmd === 'pair') return pairCommand({dataDir, flags});
  if (cmd === 'watch') return watchCommand({dataDir, flags});
  if (cmd === 'products') return productsCommand({dataDir, rest, flags});
  if (cmd === 'agent') return agentCommand({dataDir, rest, flags});
  if (cmd === 'auth') return authCommand({dataDir, rest, flags});
  if (cmd === 'draft') return draftCommand({dataDir, flags});
  if (cmd === 'sf-points') return sfPointsCommand({dataDir, rest, flags});
  if (cmd === 'commit') return commitCommand({dataDir, rest, flags});
  if (cmd === 'track') return trackCommand({dataDir, rest, flags});
  if (cmd === 'cancel') return cancelCommand({dataDir, rest, flags});
  if (cmd === 'print') return printCommand({dataDir, rest, flags});
  if (cmd === 'service') return serviceCommand({dataDir, rest, flags});
  if (cmd === 'privacy') return privacyCommand({dataDir, rest, flags});
  if (cmd === 'update') return updateCommand({dataDir, flags});

  if (cmd === 'status') {
    const engine = new CourierEngine({dataDir});
    console.log(JSON.stringify(await engine.getStatus(), null, 2));
    return;
  }

  console.log(`CourierMCP Client (MIT Open-Source)
Usage:
  couriermcp init [--api-url URL]       Initialize ~/.couriermcp/config.json
  couriermcp login                      Browser device flow to obtain a free shop key
  couriermcp auth <sf|jd|status|renew>  Local carrier login (sf|sf.website|jd|jd.web_send|jd.portal) or status
  couriermcp doctor                     Inspect Node, Worker, printer & session readiness
  couriermcp setup --host <host>        Print/install host config (claude|antigravity|gemini|codex|cursor|hermes|muse|grokbot|rest|desk)
                                        (gemini/hermes/muse merge into their local config; --dry-run to preview)
  couriermcp --version                  Print client version (${CLIENT_VERSION})
  couriermcp mcp                        Run MCP 2025-06-18 over stdio
  couriermcp serve [--port N] [--allowed-host HOST]
                                        Run loopback REST API + Streamable HTTP MCP (127.0.0.1:3781)
  couriermcp desk                       Run Web Order Helper for IG/WhatsApp shops (127.0.0.1:3782)
  couriermcp status                     Show local health & carrier session expiry
  couriermcp pair [--label NAME] [--rotate] [--web-url URL]
                                        Show a single-use phone pairing QR (interactive terminal only)
  couriermcp pair --list | --revoke ID  List or revoke paired phones
  couriermcp watch [--interval 3000] [--no-ws] [--replace-key]
                                        Receive one-off link orders & phone requests (outbound only)
  couriermcp draft --carrier sf|jd ...  Create a single-use shipment draft preview (--to-point CODE for SF HK locker/station)
  couriermcp sf-points [search] <query> [--code CODE] [--district DIST] [--type locker|station|cvs|partner]
                                        Search Hong Kong SF Express Smart Lockers, SF Stations, CVS & partner pickup points
  couriermcp commit --draft <draftId>   Commit a confirmed draftId to book the parcel
  couriermcp track <waybillNo>          Track a waybill (auto-detects SF / JD)
  couriermcp cancel <waybillNo>         Create a cancel preview (use --commit <id> to confirm)
  couriermcp print <waybillNo>          Preview and print half-page A4 waybill (--preview-only)
  couriermcp service install|status|uninstall [--target watch|serve|both] [--dry-run] [--force]
                                        Install/manage macOS LaunchAgent or Linux systemd user service
  couriermcp privacy status|purge [--days 30] [--dry-run]
                                        Inspect or purge old local customer PII (keeps safety locks)
  couriermcp update [--check] [--to X.Y.Z] [--force]
                                        Check or update @couriermcp/client to the latest verified release
  couriermcp agent link|token [--label NAME] [--scopes mcp:read,mcp:draft,...]
                                        Connect a cloud AI (Google Gemini, Meta Muse, Claude, ChatGPT) to the remote MCP
                                        (interactive terminal only; link = one-time code, token = static bearer)
  couriermcp agent list | revoke <id> | revoke-all
                                        List or revoke AI connections
  couriermcp products list|add|remove   Manage ~/.couriermcp/products.json
                                        (add "<name>" [--weight-grams G|--weight-kg K] [--price HKD] [--sku S])`);
}

main().catch(err => {
  console.error(JSON.stringify({ok: false, error: {code: err.code || 'cli_error', message: err.message}}));
  process.exitCode = 1;
});
