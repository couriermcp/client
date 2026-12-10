import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {hostname, tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import {
  CdpPage,
  CdpSocket,
  assertDeclarativeConfig,
  assertLaunchArgs,
  chromeArgs,
  createPipeReader,
  encodePipeMessage,
  launchChrome,
  loadSignedWebConfig,
  originAllowed,
  pageCall,
  trustedWebConfigKeys,
  verifySignedWebConfig,
  waitProfileUnlocked,
  withChromeSession,
} from '../src/browser/cdp.mjs';
import {signer, testWebConfig} from './web-config-fixture.mjs';

test('chromeArgs: headless=new over --remote-debugging-pipe on a dedicated profile; no TCP port, no mock keychain', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-chrome-'));
  try {
    const args = chromeArgs(join(dir, 'chrome-profile'));
    assert.ok(args.includes('--headless=new'));
    assert.ok(args.includes('--remote-debugging-pipe'));
    assert.ok(args.includes(`--user-data-dir=${join(dir, 'chrome-profile')}`));
    assert.equal(args.some(arg => /remote-debugging-port|mock-keychain/.test(arg)), false);
    for (const bad of [
      ['--headless=new', `--user-data-dir=${dir}`, '--remote-debugging-port=9222', '--remote-debugging-pipe'],
      ['--headless=new', `--user-data-dir=${dir}`, '--remote-debugging-pipe', '--use-mock-keychain'],
      ['--headless=new', `--user-data-dir=${dir}`],
      ['--headless=new', '--remote-debugging-pipe'],
    ]) assert.throws(() => assertLaunchArgs(bad), {code: 'chrome_profile_required'});
    assert.throws(() => chromeArgs(''), {code: 'chrome_profile_required'});
    // A dangling symlink or a file in the profile's place would make Chrome fall back to the everyday profile.
    await symlink(join(dir, 'missing'), join(dir, 'dangling'));
    assert.throws(() => chromeArgs(join(dir, 'dangling')), {code: 'chrome_profile_missing'});
    await writeFile(join(dir, 'file'), 'x');
    assert.throws(() => chromeArgs(join(dir, 'file')), {code: 'chrome_profile_missing'});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('pipe framing: NUL-terminated messages survive arbitrary chunking', () => {
  const got = [];
  const read = createPipeReader(text => got.push(JSON.parse(text)));
  const wire = Buffer.concat([encodePipeMessage('{"id":1}'), encodePipeMessage('{"id":2,"t":"中文"}')]);
  for (let i = 0; i < wire.length; i += 3) read(wire.subarray(i, i + 3));
  assert.deepEqual(got, [{id: 1}, {id: 2, t: '中文'}]);
});

function fakeTransport(reply) {
  const sent = [];
  let handler;
  return {
    sent,
    transport: {
      send(text) {
        const message = JSON.parse(text);
        sent.push(message);
        queueMicrotask(() => { const out = reply(message); if (out) handler(JSON.stringify(out)); });
      },
      onMessage(fn) { handler = fn; },
      close() {},
    },
    emit: message => handler(JSON.stringify(message)),
  };
}

test('CdpSocket: results, protocol errors, events by session, and a dead browser settles everything', async () => {
  const fake = fakeTransport(message => (message.method === 'Bad.call' ? {id: message.id, error: {message: 'nope'}} : message.method === 'Never' ? null : {id: message.id, result: {echo: message.method}}));
  const socket = new CdpSocket(fake.transport, {timeoutMs: 200});
  assert.deepEqual(await socket.send('Target.createTarget', {url: 'about:blank'}), {echo: 'Target.createTarget'});
  await assert.rejects(socket.send('Bad.call'), {code: 'cdp_failed'});
  const event = socket.waitFor('Page.loadEventFired', 'S1');
  fake.emit({method: 'Page.loadEventFired', sessionId: 'S2', params: {n: 1}});
  fake.emit({method: 'Page.loadEventFired', sessionId: 'S1', params: {n: 2}});
  assert.deepEqual(await event, {n: 2});
  const pending = socket.send('Never');
  socket.fail(Object.assign(new Error('browser_exited'), {code: 'browser_exited'}));
  await assert.rejects(pending, {code: 'browser_exited'});
  await assert.rejects(socket.send('After'), {code: 'browser_exited'});
});

test('CdpPage: navigation is origin-locked to the signed config\'s https origins', async () => {
  const fake = fakeTransport(message => {
    if (message.method === 'Page.navigate') queueMicrotask(() => fake.emit({method: 'Page.loadEventFired', sessionId: message.sessionId, params: {}}));
    if (message.method === 'Runtime.evaluate') return {id: message.id, result: {result: {value: 42}}};
    return {id: message.id, result: {}};
  });
  const page = new CdpPage(new CdpSocket(fake.transport), 'S1', 'T1', {allowedOrigins: testWebConfig().allowedOrigins});
  await page.navigate('https://www.jdl.com/zh-HK/search/orderList/');
  for (const url of ['http://www.jdl.com/', 'https://evil.test/', 'https://www.jdl.com.evil.test/', 'javascript:alert(1)', 'file:///etc/passwd']) {
    await assert.rejects(page.navigate(url), {code: 'page_origin_denied'}, url);
  }
  assert.equal(await page.evaluate('1'), 42);
  assert.equal(originAllowed('https://wl.jdl.com/x', ['https://wl.jdl.com']), true);
});

test('signed web config: verified against pinned raw Ed25519 keys only; canonical text recomputed locally', () => {
  const key = signer();
  const envelope = key.envelope();
  const config = verifySignedWebConfig(envelope, {trustedKeys: [key.publicKeyRaw]});
  assert.equal(config.noRemoteCodeExecution, true);
  assert.ok(Object.isFrozen(config.portal.methods));

  assert.throws(() => verifySignedWebConfig(envelope, {trustedKeys: []}), {code: 'web_config_untrusted', reason: 'no_pinned_key'});
  assert.throws(() => verifySignedWebConfig(envelope, {trustedKeys: [signer().publicKeyRaw]}), {code: 'web_config_untrusted', reason: 'key_not_pinned'});
  // The envelope's own canonical text is never trusted: an edited config fails.
  const edited = {...envelope, config: {...envelope.config, allowedOrigins: ['https://evil.test']}};
  assert.throws(() => verifySignedWebConfig(edited, {trustedKeys: [key.publicKeyRaw]}), {code: 'web_config_untrusted', reason: 'bad_signature'});
  // A config the key really signed must still be the declarative schema.
  const loose = key.envelope({...testWebConfig(), noRemoteCodeExecution: false});
  assert.throws(() => verifySignedWebConfig(loose, {trustedKeys: [key.publicKeyRaw]}), {code: 'web_config_invalid'});
  const http = key.envelope({...testWebConfig(), allowedOrigins: ['http://www.jdl.com']});
  assert.throws(() => verifySignedWebConfig(http, {trustedKeys: [key.publicKeyRaw]}), {code: 'web_config_invalid'});
  assert.throws(() => verifySignedWebConfig({...envelope, alg: 'rsa'}, {trustedKeys: [key.publicKeyRaw]}), {code: 'web_config_invalid'});
});

test('declarative check refuses anything but plain JSON data', () => {
  assertDeclarativeConfig({a: [1, 'x', null, true, {b: 2}]});
  for (const bad of [{f() {}}, {n: Number.NaN}, {d: new Date()}, {s: 'x'.repeat(5000)}, {m: new Map()}]) {
    assert.throws(() => assertDeclarativeConfig(bad), {code: 'web_config_invalid'});
  }
});

test('trusted keys come from the pinned list, config.jd.webConfigPublicKeys and COURIERMCP_WEB_CONFIG_PUBKEYS', () => {
  const a = signer().publicKeyRaw;
  const b = signer().publicKeyRaw;
  assert.deepEqual(trustedWebConfigKeys({config: {jd: {webConfigPublicKeys: [a, 'short']}}, env: {COURIERMCP_WEB_CONFIG_PUBKEYS: ` ${b}, ${a} `}, pinned: []}), [a, b]);
  assert.deepEqual(trustedWebConfigKeys({config: {}, env: {}, pinned: []}), []);
});

test('loadSignedWebConfig fetches from the Worker and verifies with the configured key', async () => {
  const key = signer();
  const posts = [];
  const engine = {
    async getConfig() { return {jd: {webConfigPublicKeys: [key.publicKeyRaw]}}; },
    async workerClient() { return {async post(path, body) { posts.push([path, body]); return {data: key.envelope()}; }}; },
  };
  const config = await loadSignedWebConfig(engine);
  assert.equal(config.send.pageApi.createMethod, 'createOrder');
  assert.deepEqual(posts, [['/v1/jd/web/config', {}]]);
});

test('pageCall serializes a self-contained function with JSON arguments', () => {
  function probe(cfg, vars) { return `${cfg.name}:${vars.code}:${typeof window}`; }
  const expression = pageCall(probe, {name: 'x'}, {code: 'JD1"); alert(1); ("'});
  assert.equal(vm.runInNewContext(expression, {window: {}}), 'x:JD1"); alert(1); (":object');
  assert.throws(() => pageCall('1+1'), {code: 'page_script_invalid'});
});

test('waitProfileUnlocked: a stale lock from a dead pid on this host is ignored; a live one is waited on', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-lock-'));
  try {
    assert.equal(await waitProfileUnlocked(dir, 10), true);
    await symlink(`${hostname()}-999999`, join(dir, 'SingletonLock'));
    assert.equal(await waitProfileUnlocked(dir, 10, {isAlive: () => false}), true);
    assert.equal(await waitProfileUnlocked(dir, 30, {isAlive: () => true, pollMs: 5}), false);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('launchChrome: spawns with a CDP pipe on fds 3/4 and stubs window.print in every new page', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-launch-'));
  try {
    const sent = [];
    let spawned;
    const spawnImpl = (binary, args, options) => {
      const child = new EventEmitter();
      const out = new EventEmitter();
      child.stdio = [null, null, null, {
        write(buffer) {
          const message = JSON.parse(buffer.subarray(0, buffer.length - 1).toString('utf8'));
          sent.push(message);
          const result = message.method === 'Target.createTarget' ? {targetId: 'T1'} : message.method === 'Target.attachToTarget' ? {sessionId: 'S1'} : {};
          queueMicrotask(() => out.emit('data', encodePipeMessage(JSON.stringify({id: message.id, result}))));
        },
      }, out];
      child.stderr = {resume() {}};
      child.kill = () => {};
      spawned = {binary, args, options};
      return child;
    };
    const browser = launchChrome({profile: join(dir, 'p'), binary: '/opt/chrome', spawnImpl, allowedOrigins: ['https://www.jdl.com']});
    const page = await browser.newPage();
    assert.equal(spawned.binary, '/opt/chrome');
    assert.deepEqual(spawned.options.stdio, ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']);
    assert.deepEqual(sent.map(m => m.method), ['Target.createTarget', 'Target.attachToTarget', 'Page.enable', 'Page.addScriptToEvaluateOnNewDocument']);
    assert.match(sent[3].params.source, /window\.print = /);
    assert.equal(page.sessionId, 'S1');
    await assert.rejects(page.navigate('https://evil.test/'), {code: 'page_origin_denied'});
    browser.close();
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('withChromeSession: chrome lock per profile, profile_in_use, and the browser always closes', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-session-'));
  try {
    const events = [];
    const launch = async ({profile, allowedOrigins}) => {
      events.push(['launch', profile.endsWith('chrome-profile'), allowedOrigins.length]);
      return {newPage: async () => ({close: async () => events.push(['page.close'])}), close: () => events.push(['browser.close'])};
    };
    const options = {dataDir, profileDir: join(dataDir, 'chrome-profile'), profileName: 'chrome-profile', allowedOrigins: ['https://www.jdl.com'], launch, waitUnlocked: async () => true};
    assert.equal(await withChromeSession(options, async () => 'done'), 'done');
    await assert.rejects(withChromeSession(options, async () => { throw Object.assign(new Error('x'), {code: 'portal_page_changed'}); }), {code: 'portal_page_changed'});
    assert.deepEqual(events.filter(([e]) => e === 'browser.close').length, 2);
    await assert.rejects(withChromeSession({...options, waitUnlocked: async () => false}, async () => 'never'), {code: 'profile_in_use'});
    await assert.rejects(withChromeSession({...options, allowedOrigins: []}, async () => 'never'), {code: 'web_config_invalid'});

    // Two concurrent sessions on one profile never run inside the lock together.
    await mkdir(join(dataDir, 'locks'), {recursive: true});
    let inside = 0;
    let maxInside = 0;
    const slow = async () => { inside++; maxInside = Math.max(maxInside, inside); await new Promise(r => setTimeout(r, 30)); inside--; };
    const results = await Promise.allSettled([withChromeSession(options, slow), withChromeSession(options, slow)]);
    assert.equal(maxInside, 1);
    assert.ok(results.some(r => r.status === 'fulfilled'));
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
});
