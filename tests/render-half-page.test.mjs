import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {RENDER_SCRIPT, pngTextChunks, verifySlipWithRenderer} from '../src/print/paper-guard.mjs';
import {resolvePython} from '../src/print/python.mjs';
import {hasPython, sfGridHash, sfSlipPages} from './print-fixtures.mjs';

const execFileAsync = promisify(execFile);
const VECTORS = fileURLToPath(new URL('./fixtures/qrcode-1.5.4-vectors.json', import.meta.url));
const SF = 'SF1688000001';

const PY_ENV = {...process.env, PYTHONDONTWRITEBYTECODE: '1'};
const render = async args => {
  const py = await resolvePython();
  const {stdout} = await execFileAsync(py, [RENDER_SCRIPT, ...args], {maxBuffer: 8 * 1024 * 1024, env: PY_ENV});
  return JSON.parse(stdout);
};
const refusal = async args => {
  const py = await resolvePython();
  return execFileAsync(py, [RENDER_SCRIPT, ...args], {env: PY_ENV}).then(
    () => assert.fail('expected a refusal'),
    err => ({exit: err.code, code: String(err.stderr || '').trim().split('\n').pop()}),
  );
};

test('QR: every qrcode@1.5.4 vector matches version, mask and module bits', async t => {
  if (!(await hasPython([]))) return t.skip('python3 not installed');
  const {vectors} = JSON.parse(await readFile(VECTORS, 'utf8'));
  assert.ok(vectors.length >= 31);
  const script = [
    'import importlib.util, json, sys',
    `spec = importlib.util.spec_from_file_location('renderer', ${JSON.stringify(RENDER_SCRIPT)})`,
    'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
    `vectors = json.load(open(${JSON.stringify(VECTORS)}, encoding='utf-8'))['vectors']`,
    'out = []',
    'for v in vectors:',
    '    s = mod.qr_symbol(v["payload"])',
    '    out.append({"version": s["version"], "mask": s["mask"], "size": s["size"], "bits": "".join(str(c) for row in s["modules"] for c in row)})',
    'print(json.dumps(out))',
  ].join('\n');
  const py = await resolvePython();
  const {stdout} = await execFileAsync(py, ['-B', '-c', script], {maxBuffer: 16 * 1024 * 1024, env: PY_ENV});
  const got = JSON.parse(stdout);
  vectors.forEach((vector, index) => {
    assert.deepEqual(
      {version: got[index].version, mask: got[index].mask, size: got[index].size, bits: got[index].bits},
      {version: vector.version, mask: vector.mask, size: vector.size, bits: vector.bits},
      `vector ${index}: ${vector.payload.slice(0, 40)}`,
    );
  });
});

test('QR CLI: segments switch modes for digit and alphanumeric runs', async t => {
  if (!(await hasPython([]))) return t.skip('python3 not installed');
  const qr = await render(['--qr-matrix', `MMM={'k1':'852','k5':'${SF}','k7':'a1b2c3d4'}`]);
  assert.equal(qr.size, qr.version * 4 + 17);
  assert.equal(qr.bits.length, qr.size * qr.size);
  assert.ok(qr.mask >= 0 && qr.mask <= 7);
  assert.ok(Array.isArray(qr.segments) && qr.segments.length >= 1);
});

test('Code128: B with a C switch for the digit run, one checksum and a single stop', async t => {
  if (!(await hasPython([]))) return t.skip('python3 not installed');
  const code = await render(['--code128', SF]);
  assert.deepEqual(code.values, [104, 51, 38, 99, 16, 88, 0, 0, 1, 10, 106]);
  assert.ok(code.pattern.endsWith('2331112'));
  assert.equal(code.pattern.indexOf('2331112'), code.pattern.length - 7, 'exactly one stop pattern');
});

test('geometry: A4 landscape, 148.5 mm halves, 12 -> 11.5 -> 11 pt at a 1.35 line box (35/36/38 lines)', async t => {
  if (!(await hasPython([]))) return t.skip('python3 not installed');
  const g = await render(['--geometry']);
  assert.deepEqual(g.pagePx, [2970, 2100]);
  assert.equal(g.halfMm, 148.5);
  assert.equal(g.lineBox, 1.35);
  assert.deepEqual(g.linesPerPt, {'12.0': 35, '11.5': 36, '11.0': 38});
  assert.deepEqual(g.fit, {sf: 'native', jd: 'fit-half'});
});

test('image hosts: only https sf-express.com on 443; others exit 3 label_image_host_denied', async t => {
  if (!(await hasPython([]))) return t.skip('python3 not installed');
  assert.deepEqual(await render(['--check-image-url', 'https://img.sf-express.com/logo.png']), {allowed: true, ok: true});
  for (const url of ['http://www.sf-express.com/a.png', 'https://sf-express.com.evil.test/a.png', 'https://user:pw@www.sf-express.com/a.png', 'https://www.sf-express.com:8443/a.png', 'https://example.com/a.png']) {
    assert.deepEqual(await refusal(['--check-image-url', url]), {exit: 3, code: 'label_image_host_denied'}, url);
  }
});

async function sfSheet(dir, {text = null, items = null} = {}) {
  const pages = sfSlipPages(SF);
  const pagesFile = join(dir, `${SF}-pages.json`);
  const label = join(dir, `${SF}-label.png`);
  const out = join(dir, `${SF}-half-page.png`);
  const grids = join(dir, 'grids.json');
  await writeFile(pagesFile, JSON.stringify({pages}));
  await writeFile(grids, JSON.stringify({[sfGridHash(pages)]: []}));
  await render(['--render-pages', pagesFile, '--out', label]);
  const args = ['--carrier', 'sf', '--label', label, '--pages', pagesFile, '--out', out, '--trusted-grids', grids];
  if (text != null) {
    const textFile = join(dir, 'slip.txt');
    await writeFile(textFile, text);
    args.push('--text-file', textFile);
  }
  if (items) {
    const packing = join(dir, 'packing.json');
    await writeFile(packing, JSON.stringify({title: 'Packing slip', waybillNo: SF, items}));
    args.push('--packing', packing);
  }
  return {meta: await render(args), out, grids, label, pagesFile};
}

test('text fit steps 12 -> 11.5 -> 11 pt and reports the omitted line count', async t => {
  if (!(await hasPython(['PIL']))) return t.skip('python3 Pillow not installed');
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-render-'));
  try {
    const lines = n => Array.from({length: n}, (_, i) => `line ${i + 1}`).join('\n');
    const cases = [[35, 'full', 12, 0], [36, 'reduced', 11.5, 0], [38, 'reduced', 11, 0], [45, 'truncated', 11, 8]];
    for (const [count, fit, pt, omitted] of cases) {
      const {meta} = await sfSheet(dir, {text: lines(count)});
      assert.deepEqual([meta.textFit, meta.textPt, meta.textLinesOmitted], [fit, pt, omitted], `${count} lines`);
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('SF sheet: native placement, PNG marks, and --verify-sheet rebuilds the left half', async t => {
  if (!(await hasPython(['PIL']))) return t.skip('python3 Pillow not installed');
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-render-'));
  try {
    const {meta, out, grids} = await sfSheet(dir, {items: ['濾杯 × 2']});
    assert.deepEqual([meta.fit, meta.labelPlacement, meta.labelScale, meta.waybillNo], ['native', 'native', 1, SF]);
    assert.match(meta.sheetSha256, /^[0-9a-f]{64}$/);
    const marks = pngTextChunks(await readFile(out));
    assert.equal(marks['CourierMCP-HalfPage'], 'v1');
    assert.equal(JSON.parse(marks['CourierMCP-Slip']).id, SF);
    const verified = await verifySlipWithRenderer({file: out, id: SF, carrier: 'sf', trustedGridsFile: grids});
    assert.equal(verified.verified, true);
    assert.ok(verified.inkRatio >= 0.01 && verified.inkRatio <= 0.6);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('SF refusals: untrusted grid, a QR without the waybill, and an edited left half', async t => {
  if (!(await hasPython(['PIL']))) return t.skip('python3 Pillow not installed');
  const dir = await mkdtemp(join(tmpdir(), 'cmcp-render-'));
  try {
    const {out, grids, label, pagesFile} = await sfSheet(dir);
    // Without the trusted-grids file the drawn page is not an SF platform slip.
    assert.deepEqual(await refusal(['--carrier', 'sf', '--label', label, '--pages', pagesFile, '--out', out]), {exit: 1, code: 'label_not_platform'});

    const pages = sfSlipPages(SF);
    pages[0].items.find(item => item.type === 'qrcode').value = "MMM={'k5':'SF0000000000','k7':'aa'}";
    await writeFile(pagesFile, JSON.stringify({pages}));
    await render(['--render-pages', pagesFile, '--out', label]);
    assert.deepEqual(await refusal(['--carrier', 'sf', '--label', label, '--pages', pagesFile, '--out', out, '--trusted-grids', grids]), {exit: 1, code: 'label_not_platform'});

    const fresh = await sfSheet(dir);
    // Swap the label PNG beside the sheet for a different drawing: verify fails.
    const other = sfSlipPages(SF, {extraText: '別的店'});
    await writeFile(fresh.pagesFile, JSON.stringify({pages: other}));
    await render(['--render-pages', fresh.pagesFile, '--out', fresh.label]);
    await assert.rejects(verifySlipWithRenderer({file: fresh.out, id: SF, carrier: 'sf', trustedGridsFile: fresh.grids}), {code: 'label_not_platform', notSent: true});
    await assert.rejects(verifySlipWithRenderer({file: fresh.out, id: 'SF1688000009', carrier: 'sf', trustedGridsFile: fresh.grids}), {code: 'label_not_platform'});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
