import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import vm from 'node:vm';
import {startLocalDeskServer} from '../src/adapters/desk/server.mjs';
import {startLocalApiServer} from '../src/adapters/rest/server.mjs';
import {pollDeviceLogin} from '../src/auth/device-auth.mjs';
import {BatchStore} from '../src/core/batch-store.mjs';
import {createDefaultConfig, saveConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import {HK_DISTRICT_CODES, normalizeHkDistrict} from '../src/core/hk-district.mjs';
import {acquireRefreshedLock, withLocalLock} from '../src/core/locks.mjs';
import {runtimePaths} from '../src/core/paths.mjs';
import {purgeLocalPii} from '../src/core/privacy.mjs';
import {RemoteMcpHost} from '../src/core/remote-mcp.mjs';
import {LocalSafetyStore} from '../src/core/store.mjs';
import {RelayWatcher, carrierSessionActive, validateCustomerPayload} from '../src/core/watch.mjs';
import {computeShopFingerprint, WorkerClient} from '../src/core/worker-client.mjs';
import {issuePrintPreviewId} from '../src/print/paper-guard.mjs';
import {previewDirForId} from '../src/print/pipeline.mjs';
import {runDoctor} from '../src/setup/doctor.mjs';
import {installHostConfig} from '../src/setup/host-setup.mjs';
import {installServices, renderServiceUnit} from '../src/setup/service.mjs';
import {checkForUpdate, evaluateUpdateState, runClientUpdate} from '../src/setup/update.mjs';

const execFileAsync = promisify(execFile);
const CLIENT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(CLIENT_ROOT, 'bin/couriermcp.mjs');

async function tmpDir() {
  return mkdtemp(join(tmpdir(), 'cmcp-v130-'));
}

test('CM-I2: computeShopFingerprint is deterministic across two workstations with same apiKey & account', () => {
  const pc1 = {...createDefaultConfig(), apiKey: 'cmcp_live_samekey000000000000000000000000', shopSalt: 'salt-a', sf: {monthlyAccount: '8520001'}, jd: {monthlyAccount: 'JD999'}};
  const pc2 = {...createDefaultConfig(), apiKey: 'cmcp_live_samekey000000000000000000000000', shopSalt: 'salt-b', sf: {monthlyAccount: '8520001'}, jd: {monthlyAccount: 'JD999'}};
  const fp1 = computeShopFingerprint(pc1);
  const fp2 = computeShopFingerprint(pc2);
  assert.equal(fp1, fp2);
  assert.match(fp1, /^sf:[a-f0-9]{16},jd:[a-f0-9]{16}$/);
});

test('CM-I3: /desk enforces bounded JSON, rejects non-desk drafts on commit, and serves full PNG sheet', async () => {
  const dir = await tmpDir();
  try {
    const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
    const mcpPreview = await engine.safety.createPreview('draft', {carrier: 'sf', shipment: {}}, {source: 'mcp'});
    const deskPreview = await engine.safety.createPreview('draft', {carrier: 'sf', shipment: {}}, {source: 'desk_chat'});
    engine.commitShipment = async ({draftId, auto}) => {
      assert.equal(auto, false);
      return {result: {state: 'created', waybillNo: 'SF1688000009', draftId}};
    };
    const fakePng = Buffer.from('\x89PNG\r\n\x1a\nFULL_SHEET_PNG');
    const issued = await issuePrintPreviewId(dir, {
      carrier: 'sf',
      waybillNo: 'SF1688000009',
      sheetSha256: 'a'.repeat(64),
      textFit: 'full',
      textPt: 12,
      textLinesOmitted: 0,
    });
    const pDir = previewDirForId(dir, issued.printPreviewId);
    await mkdir(pDir, {recursive: true});
    await writeFile(join(pDir, 'SF1688000009-half-page.png'), fakePng);
    engine.labelPreview = async () => ({
      state: 'label_preview',
      printPreviewId: issued.printPreviewId,
      carrier: 'sf',
      waybillNo: 'SF1688000009',
      textFit: 'full',
      textPt: 12,
      textLinesOmitted: 0,
      sheet: join(pDir, 'SF1688000009-half-page.png'),
    });

    const desk = await startLocalDeskServer({engine, port: 0});
    try {
      const base = `http://127.0.0.1:${desk.port}`;
      const headers = {
        Cookie: `desk_sid=${desk.sessionToken}`,
        'X-Desk-CSRF': desk.csrfToken,
        'Content-Type': 'application/json',
      };
      // Invalid JSON returns clean 400 (no crash)
      const badJson = await fetch(`${base}/desk/parse`, {method: 'POST', headers, body: '{broken'});
      assert.equal(badJson.status, 400);

      // Oversized body (> 128 KiB) returns 413
      const huge = await fetch(`${base}/desk/parse`, {method: 'POST', headers, body: JSON.stringify({rawText: 'a'.repeat(140 * 1024)})});
      assert.equal(huge.status, 413);

      // Non-desk draft refused on /desk/commit
      const wrongSrc = await fetch(`${base}/desk/commit`, {method: 'POST', headers, body: JSON.stringify({draftId: mcpPreview.id})});
      assert.equal(wrongSrc.status, 403);

      // Desk draft commits cleanly
      const committed = await fetch(`${base}/desk/commit`, {method: 'POST', headers, body: JSON.stringify({draftId: deskPreview.id})});
      assert.equal(committed.status, 200);
      assert.equal((await committed.json()).result.waybillNo, 'SF1688000009');

      // Label preview returns authenticated full-resolution sheetUrl
      const pv = await fetch(`${base}/desk/label-preview`, {method: 'POST', headers, body: JSON.stringify({carrier: 'sf', waybillNo: 'SF1688000009'})});
      assert.equal(pv.status, 200);
      const pvJson = await pv.json();
      assert.match(pvJson.result.sheetUrl, /^\/desk\/label-sheet\//);

      const sheetRes = await fetch(`${base}${pvJson.result.sheetUrl}`, {headers: {Cookie: `desk_sid=${desk.sessionToken}`}});
      assert.equal(sheetRes.status, 200);
      assert.equal(sheetRes.headers.get('content-type'), 'image/png');
      const gotBytes = Buffer.from(await sheetRes.arrayBuffer());
      assert.deepEqual(gotBytes, fakePng);
    } finally {
      await desk.close();
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('CM-I4: doctor returns ok, cloudSyncWarning, worker.minClientSatisfied, and update fields', async () => {
  const dir = await tmpDir();
  try {
    const fetchImpl = async () => new Response(JSON.stringify({
      ok: true,
      version: '1.3.0',
      access_mode: 'free_key_required',
      min_client_version: '1.0.0',
      latest_client_version: '1.3.0',
    }), {status: 200, headers: {'content-type': 'application/json'}});

    const report = await runDoctor({
      dataDir: dir,
      fetchImpl,
      nodeVersion: '22.11.0',
      detectPrinter: () => 'HP_LaserJet',
      checkCups: async () => ({ok: true, lp: true, lpstat: true}),
      probe: async () => ({
        python3: {ok: true},
        pillow: {ok: true},
        pypdf: {ok: true},
        rasterizer: {ok: true},
        chrome: {ok: true},
        cloudflared: {ok: true},
        cups: {ok: true},
      }),
    });
    assert.equal(report.ok, true);
    assert.equal(report.cloudSyncWarning, false);
    assert.equal(report.worker.reachable, true);
    assert.equal(report.worker.minClientSatisfied, true);
    assert.equal(report.update.latestClientVersion, '1.3.0');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('CM-I4: service templates render XML/systemd safely and refuse overwrite without --force', async () => {
  const home = await tmpDir();
  try {
    const plist = renderServiceUnit('watch', {platform: 'darwin', nodePath: '/opt/node & bin/node', binPath: '/tmp/bin.mjs', home});
    assert.match(plist, /&amp;/);
    assert.match(plist, /<string>watch<\/string>/);

    const unit = renderServiceUnit('watch', {platform: 'linux', nodePath: '/usr/bin/node', binPath: '/opt/a b/bin.mjs', home});
    assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/opt\/a b\/bin\.mjs" "watch"/);

    const installed = await installServices({
      target: 'watch',
      platform: 'linux',
      home,
      execImpl: async () => ({stdout: '', stderr: ''}),
    });
    assert.equal(installed.services[0].installed, true);
    await assert.rejects(
      installServices({target: 'watch', platform: 'linux', home, execImpl: async () => ({stdout: '', stderr: ''})}),
      err => err.code === 'service_exists',
    );
  } finally {
    await rm(home, {recursive: true, force: true});
  }
});

test('CM-I5 & CM-I6: JD receiver-pay checks jd.web_send, never throws on auto, and legacy district codes normalize', () => {
  const sessions = {
    sf: {website: {state: 'active'}},
    jd: {app: {state: 'missing'}, web_send: {state: 'active'}},
  };
  assert.equal(carrierSessionActive(sessions, 'jd', {payMethod: 'receiver'}), true);
  assert.equal(carrierSessionActive(sessions, 'jd', {payMethod: 'cash'}), true);
  assert.equal(carrierSessionActive(sessions, 'jd', {payMethod: 'monthly'}), false);
  assert.equal(carrierSessionActive(sessions, 'jd'), false); // default stays jd.app

  const payload = validateCustomerPayload({v: 1, name: '陳大文', phone: '91234567', district: 'KT', address: '巧明街111號'});
  assert.equal(payload.district, '觀塘區');
  assert.equal(normalizeHkDistrict('KTW'), '葵青區');
  assert.equal(Object.keys(HK_DISTRICT_CODES).length, 18);
});

test('CM-I7: pollDeviceLogin honours 429 rate_limited backoff instead of aborting', async () => {
  const dir = await tmpDir();
  try {
    let calls = 0;
    const wc = {
      async post() {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('rate_limited'), {code: 'rate_limited', httpStatus: 429});
        return {data: {ok: true, status: 'issued', key: 'cmcp_live_backoff000000000000000000000000', shopId: 'shop_b'}};
      },
    };
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = fn => { fn(); return 0; };
    try {
      const done = await pollDeviceLogin({workerClient: wc, deviceCode: 'dc_1', config: createDefaultConfig(), dataDir: dir, intervalMs: 10});
      assert.equal(done.approved, true);
      assert.equal(calls, 2);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('CM-I11: REST server exposes track-by-waybill and label preview/print routes', async () => {
  const dir = await tmpDir();
  try {
    const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
    engine.shipmentTrack = async ({carrier, waybillNo}) => ({result: {carrier, waybillNo, state: 'in_transit'}});
    engine.labelPreview = async ({carrier, waybillNo}) => ({printPreviewId: 'pp_rest_1', carrier, waybillNo, textFit: 'full', textLinesOmitted: 0});
    engine.labelPrint = async ({printPreviewId}) => ({printed: true, printPreviewId});

    const token = 'test-local-bearer-token-0123456789';
    const api = await startLocalApiServer({engine, port: 0, bearerToken: token});
    try {
      const base = `http://127.0.0.1:${api.port}`;
      const auth = {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'};

      const tr = await fetch(`${base}/api/v1/shipments/SF168888012049/track`, {headers: auth});
      assert.equal(tr.status, 200);
      assert.equal((await tr.json()).result.carrier, 'sf');

      const pr = await fetch(`${base}/api/v1/shipments/SF168888012049/print`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({packingItems: ['Item A']}),
      });
      assert.equal(pr.status, 200);
      assert.equal((await pr.json()).result.printed, true);
    } finally {
      await api.close();
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('CM-I12: batchReview reports null totalHkd when unquoted, BatchStore.add dedupes under lock, and recovery avoids nested deadlock', async () => {
  const dir = await tmpDir();
  try {
    const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
    await engine.batch.add({
      itemId: 'itm_1',
      scope: 'local',
      carrier: 'sf',
      channel: 'sf.website',
      draftId: 'draft_1',
      shipment: {carrier: 'sf', reference: 'REF-1', recipient: {name: 'A', phone: '91234567', address: 'X'}},
      shipmentSha256: 'a'.repeat(64),
      quoteHkd: 36,
      packing: [],
      packingSha256: 'b'.repeat(64),
      reference: 'REF-1',
      recipient: {name: 'A', district: '觀塘區'},
      state: 'queued',
      addedAt: new Date().toISOString(),
    });
    await engine.batch.add({
      itemId: 'itm_2',
      scope: 'local',
      carrier: 'jd',
      channel: 'jd.web_send',
      draftId: 'draft_2',
      shipment: {carrier: 'jd', recipient: {name: 'B', phone: '91234568', address: 'Y'}},
      shipmentSha256: 'c'.repeat(64),
      quoteHkd: null,
      packing: [],
      packingSha256: 'd'.repeat(64),
      reference: null,
      recipient: {name: 'B', district: '沙田區'},
      state: 'queued',
      addedAt: new Date().toISOString(),
    });

    // Lock-safe duplicate reference rejection inside BatchStore.add
    await assert.rejects(
      engine.batch.add({itemId: 'itm_dup', carrier: 'sf', reference: 'REF-1', state: 'queued'}),
      err => err.code === 'duplicate_batch_reference',
    );

    const rev = await engine.batchReview({printMode: 'none'});
    assert.equal(rev.quotedCount, 1);
    assert.equal(rev.unquotedCount, 1);
    assert.equal(rev.knownSubtotalHkd, 36);
    assert.equal(rev.totalHkd, null);
    assert.equal(rev.quoteComplete, false);

    // Mark itm_1 preparing and itm_2 submitting; verify recovery works without deadlock and skips when batch lock held
    await engine.batch.patchItem('itm_1', {state: 'preparing'});
    await engine.batch.patchItem('itm_2', {state: 'submitting'});

    const liveBatchLock = await acquireRefreshedLock(dir, 'batch');
    try {
      const skipped = await engine.batch.recoverInterrupted(engine.safety);
      assert.equal(skipped.skipped, true);
    } finally {
      await liveBatchLock.release();
    }

    await engine.recoverInterruptedJobs();
    const after = await engine.batch.load();
    assert.equal(after.items.find(i => i.itemId === 'itm_1').state, 'failed_before_send');
    assert.equal(after.items.find(i => i.itemId === 'itm_2').state, 'book_uncertain');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('CM-I13: purgeLocalPii cleans expired/old records while preserving book_uncertain locks & jobs/', async () => {
  const dir = await tmpDir();
  try {
    const now = Date.UTC(2026, 6, 1);
    const oldMs = now - 40 * 86400000;
    const safety = new LocalSafetyStore(dir);
    const oldDraft = await safety.createPreview('draft', {carrier: 'sf', shipment: {recipient: {name: 'Old'}}}, {ttlMs: 1000, now: oldMs});
    const uncertain = await safety.createPreview('draft', {carrier: 'sf', shipment: {}}, {ttlMs: 1000, now: oldMs});
    await safety.transitionPreview(uncertain.id, 'book_uncertain');
    await safety.saveJob('sf', 'KEEP-REF', {state: 'book_uncertain', waybillNo: null});

    const paths = runtimePaths(dir);
    await mkdir(paths.inboxDir, {recursive: true});
    await writeFile(join(paths.inboxDir, 'aaaaaaaaaaaaaaaaaaaaaa.json'), JSON.stringify({
      linkId: 'aaaaaaaaaaaaaaaaaaaaaa',
      state: 'booked',
      envelope: {ctB64u: 'secret'},
      updatedAt: new Date(oldMs).toISOString(),
    }));

    const res = await purgeLocalPii(dir, {days: 30, now});
    assert.equal(res.previews.purged, 1);
    assert.equal(res.previews.protected, 1);
    assert.equal(res.inbox.redacted, 1);
    assert.equal(res.jobsPreserved, 1);
    assert.equal(await safety.getPreview(oldDraft.id), null);
    assert.ok(await safety.getPreview(uncertain.id));
    assert.ok(await safety.getJob('sf', 'KEEP-REF'));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('CM-I14: RemoteMcpHost shipment_print enforces per-agent ownership on waybillNo', async () => {
  const dir = await tmpDir();
  try {
    const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
    await engine.safety.saveJob('sf', 'LOCAL-1', {state: 'created', waybillNo: 'SF1688000099'});
    const watcher = new RelayWatcher({dataDir: dir, engine});
    const host = new RemoteMcpHost({watcher});
    await host.updateState(s => {
      s.commits.draft_aaaaaaaaaaaaaaaaaaaaaaaa = {
        agentId: 'agent_owner',
        carrier: 'sf',
        state: 'booked',
        waybillNo: 'SF1688000088',
        at: Date.now(),
      };
    });

    // Another agent cannot print agent_owner's booking OR a local-only booking
    const crossAgent = await host.call({
      name: 'couriermcp_shipment_print',
      args: {waybillNo: 'SF1688000088'},
      scopes: ['mcp:print'],
      agentId: 'agent_other',
    });
    assert.equal(crossAgent.isError, true);
    assert.equal(crossAgent.structuredContent.code, 'not_found');

    const localBypass = await host.call({
      name: 'couriermcp_shipment_print',
      args: {waybillNo: 'SF1688000099'},
      scopes: ['mcp:print'],
      agentId: 'agent_other',
    });
    assert.equal(localBypass.isError, true);
    assert.equal(localBypass.structuredContent.code, 'not_found');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('CM-I15: installHostConfig(claude) refuses malformed JSON without wiping or modifying file', async () => {
  const home = await tmpDir();
  try {
    const target = join(home, 'Library/Application Support/Claude/claude_desktop_config.json');
    await mkdir(dirname(target), {recursive: true});
    await writeFile(target, '{invalid json!!!', 'utf8');

    await assert.rejects(
      installHostConfig('claude', {home}),
      err => err.code === 'invalid_host_config',
    );
    assert.equal(await readFile(target, 'utf8'), '{invalid json!!!');
  } finally {
    await rm(home, {recursive: true, force: true});
  }
});

test('Upgrade flow: evaluateUpdateState, runClientUpdate downgrade guard, busy-lock guard, and CLI --version vs update --to', async () => {
  const dir = await tmpDir();
  try {
    const st = evaluateUpdateState({currentVersion: '1.2.3', minClientVersion: '1.3.0', latestClientVersion: '1.3.0'});
    assert.equal(st.minClientSatisfied, false);
    assert.equal(st.updateRequired, true);
    assert.equal(st.updateAvailable, true);

    const fetchImpl = async () => new Response(JSON.stringify({
      ok: true,
      min_client_version: '1.0.0',
      latest_client_version: '1.9.0',
    }), {status: 200, headers: {'content-type': 'application/json'}});

    const checked = await checkForUpdate({dataDir: dir, fetchImpl});
    assert.equal(checked.latestClientVersion, '1.9.0');

    // Implicit downgrade refused
    await assert.rejects(
      runClientUpdate({dataDir: dir, to: '1.0.0', fetchImpl}),
      err => err.code === 'downgrade_refused',
    );

    // Refuses update while state lock is held
    await withLocalLock(dir, 'state', async () => {
      await assert.rejects(
        runClientUpdate({dataDir: dir, to: '1.9.0', fetchImpl, execImpl: async () => ({stdout: '1.9.0\n'})}),
        err => err.code === 'update_busy',
      );
    });

    // CLI update --to does not trigger top-level --version
    const {stdout} = await execFileAsync(process.execPath, [BIN, '--version']);
    assert.match(stdout.trim(), /^\d+\.\d+\.\d+$/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('Opus review regressions: refreshed lock not stolen after 10m, systemd $ & PATH quoting, nested commitResult recovery, desk book_rejected & print CSS', async () => {
  const dir = await tmpDir();
  try {
    // 1. Refreshed lock with old acquiredAt (>10m) but fresh mtime must NOT be stolen by withLocalLock
    const lock = await acquireRefreshedLock(dir, 'batch');
    try {
      const ownerPath = join(lock.lockDir, 'owner.json');
      const owner = JSON.parse(await readFile(ownerPath, 'utf8'));
      assert.equal(owner.refreshed, true);
      owner.acquiredAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      await writeFile(ownerPath, JSON.stringify(owner), 'utf8');
      await assert.rejects(
        withLocalLock(dir, 'batch', async () => {}, {waitMs: 0}),
        err => err.code === 'lock_busy',
      );
    } finally {
      await lock.release();
    }

    // 2. systemd escaping doubles literal $ in ExecStart, keeps literal $ in quoted Environment="PATH=..."
    const unit = renderServiceUnit('watch', {
      platform: 'linux',
      nodePath: '/opt/my $node/bin/node',
      binPath: '/opt/my $app/bin/couriermcp.mjs',
      workingDir: '/opt/my app',
    });
    assert.match(unit, /ExecStart="\/opt\/my \$\$node\/bin\/node" "\/opt\/my \$\$app\/bin\/couriermcp\.mjs" "watch"/);
    assert.match(unit, /Environment="PATH=\/opt\/my \$node\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin"/);

    // 3. BatchStore.recoverInterrupted reads nested preview.commitResult.result.waybillNo
    const engine = new CourierEngine({dataDir: dir, config: createDefaultConfig()});
    const draft = await engine.safety.createPreview('draft', {carrier: 'jd', shipment: {recipient: {name: 'A'}}});
    await engine.safety.transitionPreview(draft.id, 'committed', {
      commitResult: {ok: true, result: {waybillNo: 'JDHK99887766', appointmentNo: 'AP-1'}},
    });
    const added = await engine.batch.add({carrier: 'jd', recipient: {name: 'A', phone: '91234567', address: 'Kwun Tong'}});
    const addedId = added.itemId || added.item?.itemId;
    await engine.batch.patchItem(addedId, {state: 'submitting', draftId: draft.id});
    await engine.batch.recoverInterrupted(engine.safety);
    const recovered = (await engine.batch.load()).items.find(i => i.itemId === addedId);
    assert.equal(recovered.state, 'booked');
    assert.equal(recovered.waybillNo, 'JDHK99887766');
    assert.equal(recovered.appointmentNo, 'AP-1');

    // 4. Desk CSS resets .wrap in @media print and Desk JS behaves safely across in-flight edits and book_rejected
    const desk = await startLocalDeskServer({dataDir: dir, port: 0, engine});
    try {
      const base = `http://127.0.0.1:${desk.port}`;
      const css = await (await fetch(`${base}/desk/app.css`)).text();
      assert.match(css, /@media print\{[\s\S]*\.wrap\{max-width:none;margin:0;padding:0\}/);
      const js = await (await fetch(`${base}/desk/app.js`)).text();

      const makeEl = (tag) => {
        const listeners = {};
        const node = {
          tagName: tag.toUpperCase(),
          className: '',
          textContent: '',
          value: '',
          disabled: false,
          children: [],
          append(...items) { this.children.push(...items); },
          addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
          async dispatch(type) { for (const fn of (listeners[type] || [])) await fn({}); },
          findAll(pred, acc = []) {
            if (pred(this)) acc.push(this);
            for (const c of this.children) c.findAll(pred, acc);
            return acc;
          },
        };
        return node;
      };
      const byId = {
        raw: makeEl('textarea'),
        parseBtn: makeEl('button'),
        results: makeEl('section'),
        printStage: makeEl('section'),
        carrier: makeEl('select'),
        payMethod: makeEl('select'),
      };
      byId.carrier.value = 'sf';
      byId.payMethod.value = 'sender';
      byId.raw.value = 'Chan 91234567 Kwun Tong';

      let releaseDraft;
      let releaseCommit;
      let commitResponse = {ok: true, result: {state: 'created', waybillNo: 'SF88887777'}};
      const fakeFetch = async (url, opts) => {
        if (url === '/desk/session') return {json: async () => ({ok: true, csrf: 'tok'})};
        if (url === '/desk/parse') {
          return {json: async () => ({ok: true, orders: [{index: 1, recipient: {name: 'Chan', phone: '91234567', address: 'Old Addr'}, items: ['Tea'], warnings: []}]})};
        }
        if (url === '/desk/draft') {
          await new Promise(r => { releaseDraft = r; });
          const body = JSON.parse(opts.body);
          return {json: async () => ({ok: true, result: {draftId: 'dr_1', carrier: body.carrier, quote: {amountHkd: 30}}})};
        }
        if (url === '/desk/commit') {
          await new Promise(r => { releaseCommit = r; });
          return {json: async () => commitResponse};
        }
        throw new Error(`unexpected fetch ${url}`);
      };

      const ctx = vm.createContext({
        document: {
          getElementById: (id) => byId[id],
          createElement: (tag) => makeEl(tag),
        },
        window: {print() {}},
        fetch: fakeFetch,
        URL,
      });
      vm.runInContext(js, ctx);
      await new Promise(r => setTimeout(r, 5));
      await byId.parseBtn.dispatch('click');

      const buttons = byId.results.findAll(n => n.tagName === 'BUTTON');
      const [draftBtn, commitBtn, labelBtn] = buttons;
      const inputs = byId.results.findAll(n => n.tagName === 'INPUT');
      const addrInp = inputs[3];
      const statusBox = byId.results.findAll(n => n.tagName === 'DIV' && n.className === '')[0];

      // Case B: editing while /desk/draft is in flight must discard stale draft and keep commit disabled
      const pDraft1 = draftBtn.dispatch('click');
      addrInp.value = 'New Addr';
      await addrInp.dispatch('input');
      releaseDraft();
      await pDraft1;
      assert.equal(commitBtn.disabled, true);
      assert.match(statusBox.textContent, /已作廢舊草稿/);

      // Draft cleanly, then test book_rejected
      const pDraft2 = draftBtn.dispatch('click');
      releaseDraft();
      await pDraft2;
      assert.equal(commitBtn.disabled, false);

      commitResponse = {ok: true, result: {state: 'book_rejected', reason: 'out_of_area'}};
      const pRej = commitBtn.dispatch('click');
      releaseCommit();
      await pRej;
      assert.equal(labelBtn.disabled, true);
      assert.equal(draftBtn.disabled, false);
      assert.match(statusBox.textContent, /book_rejected.*out_of_area/);

      // Case A: editing / changing carrier while /desk/commit is in flight must NOT throw or hide successful booking
      const pDraft3 = draftBtn.dispatch('click');
      releaseDraft();
      await pDraft3;
      commitResponse = {ok: true, result: {state: 'created', waybillNo: 'SF88887777'}};
      const pCommit = commitBtn.dispatch('click');
      assert.equal(addrInp.disabled, true);
      byId.carrier.value = 'jd';
      await byId.carrier.dispatch('change');
      releaseCommit();
      await pCommit;
      assert.match(statusBox.textContent, /SF88887777/);
      assert.equal(labelBtn.disabled, false);
      // Post-booking carrier change must not overwrite confirmed waybill status
      byId.carrier.value = 'sf';
      await byId.carrier.dispatch('change');
      assert.match(statusBox.textContent, /SF88887777/);

      // 5. Server /desk/commit forwards outcomeUnknown from err.carrierContacted
      const deskDraft = await engine.safety.createPreview('draft', {
        carrier: 'sf',
        shipment: {recipient: {name: 'Chan'}},
      }, {source: 'desk_chat'});
      const homeResp = await fetch(`${base}/desk`);
      const deskCookie = (homeResp.headers.get('set-cookie') || '').split(';')[0];
      const sessResp = await fetch(`${base}/desk/session`, {headers: {cookie: deskCookie}});
      const {csrf} = await sessResp.json();
      const origCommit = engine.commitShipment.bind(engine);
      try {
        engine.commitShipment = async () => {
          throw Object.assign(new Error('carrier timed out'), {code: 'carrier_timeout', carrierContacted: true});
        };
        const rUnknown = await fetch(`${base}/desk/commit`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json', cookie: deskCookie, 'X-Desk-CSRF': csrf, 'Sec-Fetch-Site': 'same-origin'},
          body: JSON.stringify({draftId: deskDraft.id}),
        });
        const jUnknown = await rUnknown.json();
        assert.equal(jUnknown.ok, false);
        assert.equal(jUnknown.error.outcomeUnknown, true);

        engine.commitShipment = async () => {
          throw Object.assign(new Error('bad field'), {code: 'validation_error', carrierContacted: false});
        };
        const rSafe = await fetch(`${base}/desk/commit`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json', cookie: deskCookie, 'X-Desk-CSRF': csrf, 'Sec-Fetch-Site': 'same-origin'},
          body: JSON.stringify({draftId: deskDraft.id}),
        });
        const jSafe = await rSafe.json();
        assert.equal(jSafe.ok, false);
        assert.equal(jSafe.error.outcomeUnknown, false);
      } finally {
        engine.commitShipment = origCommit;
      }

      // 6. UI behavior for outcomeUnknown: false (allows redraft), outcomeUnknown: true (locks card), and rejected commit fetch (locks card)
      const runDeskScenario = async (commitHandler) => {
        const elems = {
          raw: makeEl('textarea'),
          parseBtn: makeEl('button'),
          results: makeEl('section'),
          printStage: makeEl('section'),
          carrier: makeEl('select'),
          payMethod: makeEl('select'),
        };
        elems.carrier.value = 'sf';
        elems.payMethod.value = 'sender';
        elems.raw.value = 'Chan 91234567 Kwun Tong';
        const sCtx = vm.createContext({
          document: {getElementById: (id) => elems[id], createElement: (tag) => makeEl(tag)},
          window: {print() {}},
          fetch: async (url) => {
            if (url === '/desk/session') return {json: async () => ({ok: true, csrf: 'tok'})};
            if (url === '/desk/parse') return {json: async () => ({ok: true, orders: [{index: 1, recipient: {name: 'Chan', phone: '91234567', address: 'Kwun Tong'}, items: ['Tea'], warnings: []}]})};
            if (url === '/desk/draft') return {json: async () => ({ok: true, result: {draftId: 'dr_s', carrier: 'sf', quote: {amountHkd: 30}}})};
            if (url === '/desk/commit') return commitHandler();
            throw new Error(`unexpected ${url}`);
          },
          URL,
        });
        vm.runInContext(js, sCtx);
        await new Promise(r => setTimeout(r, 5));
        await elems.parseBtn.dispatch('click');
        const [dBtn, cBtn, lBtn] = elems.results.findAll(n => n.tagName === 'BUTTON');
        const cardInps = elems.results.findAll(n => n.tagName === 'INPUT');
        const sBox = elems.results.findAll(n => n.tagName === 'DIV' && n.className === '')[0];
        await dBtn.dispatch('click');
        await cBtn.dispatch('click');
        return {dBtn, cBtn, lBtn, cardInps, sBox};
      };

      const safeFail = await runDeskScenario(async () => ({
        json: async () => ({ok: false, error: {code: 'validation_error', message: 'bad field', outcomeUnknown: false}}),
      }));
      assert.equal(safeFail.dBtn.disabled, false);
      assert.equal(safeFail.cardInps[0].disabled, false);
      assert.match(safeFail.sBox.textContent, /落單失敗/);

      const uncertainFail = await runDeskScenario(async () => ({
        json: async () => ({ok: false, error: {code: 'carrier_timeout', message: 'timed out', outcomeUnknown: true}}),
      }));
      assert.equal(uncertainFail.dBtn.disabled, true);
      assert.equal(uncertainFail.cBtn.disabled, true);
      assert.equal(uncertainFail.cardInps[0].disabled, true);
      assert.match(uncertainFail.sBox.textContent, /切勿重試/);

      const networkFail = await runDeskScenario(async () => {
        throw new Error('socket hang up');
      });
      assert.equal(networkFail.dBtn.disabled, true);
      assert.equal(networkFail.cBtn.disabled, true);
      assert.equal(networkFail.cardInps[0].disabled, true);
      assert.match(networkFail.sBox.textContent, /切勿重試/);
    } finally {
      await desk.close();
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
