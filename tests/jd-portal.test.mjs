import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import {pageCall} from '../src/browser/cdp.mjs';
import {JdPortal, jdLabelPdfPath, labelQueryWindow, portalLabelScript, portalVars} from '../src/carriers/jd-portal.mjs';
import {testWebConfig} from './web-config-fixture.mjs';

const JD = 'JDX000000000001';
const PDF = Buffer.from('%PDF-1.4\n% test label\n%%EOF\n');

function portalPage({text = '列印面單 運單查詢', settings = {printPreview: 1, printSize: '100*100'}, rows = [{waybillCode: JD, orderId: 'O-1'}], pdfUrl = 'https://storage.jdl.test/label/abc.pdf', pdf = PDF, withCache = true, href = 'https://logistics-center.jdl.com/searchExpress'} = {}) {
  const calls = {list: [], print: [], fetch: []};
  const apis = {
    loadSettings: async () => ({data: {code: 0, data: {settings}}}),
    listRows: async args => { calls.list.push(args); return {data: {code: 0, data: {data: rows}}}; },
    printRows: async args => { calls.print.push(args); return {data: {code: 0, data: {pdfUrl}}}; },
  };
  const cache = {m1: {exports: {a: {loadSettings: apis.loadSettings}}}, m2: {exports: {default: {listRows: apis.listRows, printRows: apis.printRows}}}, m3: {exports: null}};
  const window = {};
  if (withCache) {
    window.chunkCache = [];
    window.chunkCache.push = ([, modules, entries]) => {
      for (const [entry] of entries) {
        const req = () => {};
        req.c = cache;
        modules[entry]({}, {}, req);
      }
    };
  }
  const location = new URL(href);
  const context = {
    window,
    document: {body: {innerText: text}},
    location,
    URL,
    setTimeout,
    btoa: value => Buffer.from(value, 'latin1').toString('base64'),
    fetch: async (url, init) => {
      calls.fetch.push({url, init});
      return {ok: true, status: 200, arrayBuffer: async () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.length)};
    },
  };
  return {calls, run: expression => vm.runInNewContext(expression, context)};
}

const plain = value => JSON.parse(JSON.stringify(value));
const runScript = async (page, vars, config = testWebConfig()) => plain(await page.run(pageCall(portalLabelScript, config.portal, vars)));

test('portal script: finds the page APIs through the signed module-cache pattern and fetches the PDF same-origin', async () => {
  const config = testWebConfig();
  const page = portalPage();
  const vars = portalVars(config, JD, {now: Date.UTC(2026, 11, 10, 2)});
  const result = await runScript(page, vars);
  assert.equal(result.state, 'ready');
  assert.deepEqual(Buffer.from(result.b64, 'base64'), PDF);
  assert.deepEqual(plain(page.calls.list[0]), [{waybillCode: JD, beginTime: '2026-11-10 00:00:00', endTime: '2026-12-10 23:59:59'}, {curPage: 1, pageSize: 10}]);
  assert.deepEqual(plain(page.calls.print[0]), [{deliveryIds: [JD], orderCodes: ['O-1'], printPreview: 1, printSize: '100*100'}]);
  assert.equal(page.calls.fetch[0].url, 'https://logistics-center.jdl.com/label/abc.pdf', 'path re-based on the page origin');
  assert.equal(page.calls.fetch[0].init.credentials, 'include');
});

test('portal script: explicit stop codes', async () => {
  const cases = [
    [{text: '掃碼登錄'}, 'portal_login_required'],
    [{href: 'https://passport.jdl.com/login?x=1'}, 'portal_login_required'],
    [{withCache: false}, 'portal_page_changed'],
    [{settings: {printPreview: 2}}, 'portal_print_mode_unsupported'],
    [{settings: {}}, 'portal_page_changed'],
    [{rows: []}, 'selection_unavailable'],
    [{rows: [{waybillCode: JD}, {waybillCode: JD}]}, 'result_not_unique'],
    [{pdfUrl: 'ftp://elsewhere/x.pdf'}, 'label_unavailable'],
    [{pdf: Buffer.from('<html>login</html>')}, 'label_unavailable'],
  ];
  for (const [options, state] of cases) {
    const result = await runScript(portalPage(options), portalVars(testWebConfig(), JD));
    assert.equal(result.state, state, JSON.stringify(options));
  }
  const plugin = await runScript(portalPage({settings: {printPreview: 2}}), portalVars(testWebConfig(), JD));
  assert.equal(plugin.detail, 'print_plugin');
});

test('portal script lookup mode reads the row without requesting a label', async () => {
  const page = portalPage();
  const result = await runScript(page, portalVars(testWebConfig(), JD, {mode: 'lookup'}));
  assert.deepEqual(result, {state: 'found', orderId: 'O-1'});
  assert.equal(page.calls.print.length, 0);
});

test('labelQueryWindow uses the Hong Kong calendar day', () => {
  // 2026-12-10 18:30 UTC is already 2026-12-11 in Hong Kong.
  assert.deepEqual(labelQueryWindow(Date.UTC(2026, 11, 10, 18, 30)), {beginTime: '2026-11-11 00:00:00', endTime: '2026-12-11 23:59:59'});
});

function fakeSession(script) {
  const sessions = [];
  const evaluated = [];
  const session = async (options, fn) => {
    sessions.push(options);
    const page = {
      navigated: [],
      async navigate(url) { this.navigated.push(url); },
      async evaluate(expression) {
        const code = (expression.match(/"code":"(JD[A-Z0-9]+)"/) || [])[1];
        evaluated.push(code);
        return script(code, expression);
      },
    };
    return fn(page);
  };
  return {session, sessions, evaluated};
}

const ready = () => ({state: 'ready', b64: PDF.toString('base64')});

test('JdPortal.fetchLabel: canonical cache at label-cache/jd/<W>-label.pdf (0600), freshLabel:false reuse', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-portal-'));
  try {
    const fake = fakeSession(ready);
    const portal = new JdPortal({dataDir, loadConfig: async () => testWebConfig(), session: fake.session});
    const fresh = await portal.fetchLabel({waybillNo: JD});
    const file = jdLabelPdfPath(dataDir, JD);
    assert.ok(file.endsWith(join('label-cache', 'jd', `${JD}-label.pdf`)));
    assert.deepEqual([fresh.state, fresh.labelSource, fresh.file], ['label_ready', 'portal', file]);
    assert.deepEqual(await readFile(file), PDF);
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(fake.sessions[0].profileName, 'chrome-profile');
    assert.deepEqual(fake.sessions[0].allowedOrigins, testWebConfig().allowedOrigins);

    const reused = await portal.fetchLabel({waybillNo: JD, freshLabel: false});
    assert.equal(reused.labelSource, 'reused');
    assert.equal(fake.sessions.length, 1, 'reuse never opens the portal');

    await writeFile(file, 'not a pdf');
    assert.equal((await portal.fetchLabel({waybillNo: JD, freshLabel: false})).labelSource, 'portal', 'an invalid cache is refetched');
    assert.equal(fake.sessions.length, 2);
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
});

test('JdPortal.fetchLabel: app channel is portal_print_required; stop codes throw; bad waybills refused', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-portal-'));
  try {
    const fake = fakeSession(() => ({state: 'portal_login_required'}));
    const portal = new JdPortal({dataDir, loadConfig: async () => testWebConfig(), session: fake.session});
    await assert.rejects(portal.fetchLabel({waybillNo: JD, channel: 'jd.app'}), {code: 'portal_print_required'});
    await assert.rejects(portal.fetchLabel({waybillNo: JD}), {code: 'portal_login_required'});
    const mode = new JdPortal({dataDir, loadConfig: async () => testWebConfig(), session: fakeSession(() => ({state: 'portal_print_mode_unsupported', detail: 'cloud_print'})).session});
    await assert.rejects(mode.fetchLabel({waybillNo: JD}), {code: 'portal_print_mode_unsupported', detail: 'cloud_print'});
    const notPdf = new JdPortal({dataDir, loadConfig: async () => testWebConfig(), session: fakeSession(() => ({state: 'ready', b64: Buffer.from('nope').toString('base64')})).session});
    await assert.rejects(notPdf.fetchLabel({waybillNo: JD}), {code: 'label_unavailable'});
    await assert.rejects(portal.fetchLabel({waybillNo: '../JD1'}), {code: 'invalid_tracking_code'});
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
});

test('JdPortal.fetchLabels: one session for the batch; one failure continues; signed-out stops the rest', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-portal-'));
  const codes = ['JDX000000000001', 'JDX000000000002', 'JDX000000000003', 'JDX000000000004'];
  try {
    const fake = fakeSession(code => {
      if (code === codes[1]) return {state: 'selection_unavailable'};
      if (code === codes[2]) return {state: 'portal_login_required'};
      return ready();
    });
    const portal = new JdPortal({dataDir, loadConfig: async () => testWebConfig(), session: fake.session});
    const result = await portal.fetchLabels({waybillNos: codes});
    assert.equal(fake.sessions.length, 1);
    assert.equal(result.state, 'portal_login_required');
    assert.equal(result.stoppedAt, codes[2]);
    assert.deepEqual(result.labels.map(row => [row.waybillNo, row.state]), [[codes[0], 'label_ready'], [codes[1], 'selection_unavailable']]);
    assert.deepEqual(fake.evaluated, codes.slice(0, 3), 'nothing after the signed-out waybill is requested');

    // Cached labels are reused and never re-requested.
    await mkdir(join(dataDir, 'label-cache', 'jd'), {recursive: true});
    const again = fakeSession(ready);
    const second = new JdPortal({dataDir, loadConfig: async () => testWebConfig(), session: again.session});
    const done = await second.fetchLabels({waybillNos: [codes[0], codes[3]], freshLabel: false});
    assert.deepEqual(done.labels.map(row => [row.waybillNo, row.labelSource]), [[codes[0], 'reused'], [codes[3], 'portal']]);
    assert.deepEqual(again.evaluated, [codes[3]]);
    await assert.rejects(second.fetchLabels({waybillNos: [codes[0], codes[0]]}), {code: 'result_not_unique'});
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
});
