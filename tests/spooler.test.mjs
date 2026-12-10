import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PrintJournal, sha256Hex} from '../src/print/paper-guard.mjs';
import {
  PS_CHECK_A4,
  PS_SPOOL_HALF_PAGE,
  cupsJobs,
  isWslEnvironment,
  parseLpRequestId,
  spoolHalfPageA4,
} from '../src/print/spooler.mjs';
import {fakeCups, markedSheet, png} from './print-fixtures.mjs';

const SF = 'SF1688000002';

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-spool-'));
  const sheet = join(dataDir, `${SF}-half-page.png`);
  const bytes = markedSheet();
  await writeFile(sheet, bytes);
  const verified = [];
  const verifySlip = async options => { verified.push(options); return {verified: true}; };
  return {dataDir, sheet, sha: sha256Hex(bytes), verifySlip, verified};
}

test('WSL detection and lp request id parsing (English and zh_TW)', () => {
  assert.equal(isWslEnvironment({os: 'linux', kernel: '5.15.90.1-microsoft-standard-WSL2', env: {}}), true);
  assert.equal(isWslEnvironment({os: 'linux', kernel: '6.1.0', env: {WSL_DISTRO_NAME: 'Ubuntu'}}), true);
  assert.equal(isWslEnvironment({os: 'linux', kernel: '6.1.0', env: {}}), false);
  assert.equal(isWslEnvironment({os: 'darwin', kernel: 'microsoft', env: {}}), false);
  assert.equal(parseLpRequestId('request id is Desk-12 (1 file(s))\n'), 'Desk-12');
  assert.equal(parseLpRequestId('要求ID為Desk-13（1 個檔案）'), 'Desk-13');
  assert.equal(parseLpRequestId('lp: printer not found'), null);
});

test('PowerShell scripts: A4 check exits 23 before anything prints; spool reports an observed JobId or exits 24', () => {
  assert.match(PS_CHECK_A4, /exit 23/);
  assert.doesNotMatch(PS_CHECK_A4, /\.Print\(\)/);
  assert.match(PS_SPOOL_HALF_PAGE, /exit 24/);
  assert.match(PS_SPOOL_HALF_PAGE, /Win32_PrintJob/);
  assert.match(PS_SPOOL_HALF_PAGE, /Landscape = \$true/);
  // The payload arrives as JSON on stdin; no path or printer is spliced into the script.
  assert.doesNotMatch(PS_SPOOL_HALF_PAGE, /\$\{/);
});

test('CUPS: before/after queue diff proves the job; lp args are A4 one-sided single copy', async () => {
  const ctx = await setup();
  try {
    const cups = fakeCups({start: 41});
    const done = await spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, carrier: 'sf', pngPath: ctx.sheet, expectedSha256: ctx.sha, printer: 'Desk', execImpl: cups.execImpl, wsl: false, verifySlip: ctx.verifySlip});
    assert.deepEqual([done.printed, done.printerJobId, done.backend], [true, 'Desk-41', 'cups']);
    assert.deepEqual(cups.calls.map(([cmd, args]) => [cmd, args[0]]), [['lpstat', '-W'], ['lp', '-d'], ['lpstat', '-W']]);
    assert.deepEqual(cups.lpCalls()[0], ['-d', 'Desk', '-o', 'media=A4', '-o', 'fit-to-page', '-o', 'sides=one-sided', '-n', '1', ctx.sheet]);
    assert.equal(ctx.verified.length, 1);
    assert.equal((await new PrintJournal(ctx.dataDir).get(SF)).sheetSha256, ctx.sha);
    assert.deepEqual(await cupsJobs('Desk', {execImpl: cups.execImpl}), ['Desk-41']);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('CUPS: a job id missing after lp, or already present before, is print_job_required (journal uncertain)', async () => {
  const ctx = await setup();
  try {
    // lp claims a job that never shows in the queue.
    const ghost = fakeCups({lp: () => ({stdout: 'request id is Desk-90 (1 file(s))'})});
    await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, pngPath: ctx.sheet, printer: 'Desk', execImpl: ghost.execImpl, wsl: false, verifySlip: ctx.verifySlip}), {code: 'print_job_required'});
    assert.equal((await new PrintJournal(ctx.dataDir).get(SF)).state, 'print_uncertain');
    await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, pngPath: ctx.sheet, printer: 'Desk', execImpl: ghost.execImpl, wsl: false, verifySlip: ctx.verifySlip}), {code: 'print_uncertain'});
    assert.equal(ghost.lpCalls().length, 1, 'never silently retried');

    // A reused id that was already queued before submission proves nothing.
    const stale = fakeCups({lp: (_args, queue) => ({stdout: `request id is ${queue[0]} (1 file(s))`})});
    stale.queue.push('Desk-5');
    const sheet3 = join(ctx.dataDir, 'SF1688000003-half-page.png');
    await writeFile(sheet3, markedSheet());
    await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: 'SF1688000003', pngPath: sheet3, printer: 'Desk', execImpl: stale.execImpl, wsl: false, verifySlip: ctx.verifySlip}), {code: 'print_job_required'});
    assert.equal((await new PrintJournal(ctx.dataDir).get('SF1688000003')).state, 'print_uncertain');
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('CUPS: lp failure is print_uncertain; a missing queue before submission is notSent with no journal entry', async () => {
  const ctx = await setup();
  try {
    const broken = fakeCups({lp: () => { throw Object.assign(new Error('lp: broken'), {code: 1}); }});
    await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, pngPath: ctx.sheet, printer: 'Desk', execImpl: broken.execImpl, wsl: false, verifySlip: ctx.verifySlip}), {code: 'print_uncertain'});
    assert.equal((await new PrintJournal(ctx.dataDir).get(SF)).state, 'print_uncertain');

    const sheet2 = join(ctx.dataDir, 'SF1688000004-half-page.png');
    await writeFile(sheet2, markedSheet());
    const noQueue = fakeCups({lpstat: () => { throw Object.assign(new Error('lpstat: Invalid destination'), {code: 1}); }});
    await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: 'SF1688000004', pngPath: sheet2, printer: 'Nope', execImpl: noQueue.execImpl, wsl: false, verifySlip: ctx.verifySlip}), {code: 'printer_missing', notSent: true});
    assert.equal(await new PrintJournal(ctx.dataDir).get('SF1688000004'), null);
    assert.equal(noQueue.lpCalls().length, 0);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('sheet guard: wrong name, missing mark, mark after IDAT, wrong size or changed bytes never reach the spooler', async () => {
  const ctx = await setup();
  try {
    const cups = fakeCups();
    const run = (pngPath, extra = {}) => spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, pngPath, printer: 'Desk', execImpl: cups.execImpl, wsl: false, verifySlip: ctx.verifySlip, ...extra});
    const named = join(ctx.dataDir, 'sheet.png');
    await writeFile(named, markedSheet());
    await assert.rejects(run(named), {code: 'half_page_required', notSent: true});
    await writeFile(ctx.sheet, png(2970, 2100));
    await assert.rejects(run(ctx.sheet), {code: 'half_page_required'});
    await writeFile(ctx.sheet, png(2970, 2100, {textAfterIdat: {'CourierMCP-HalfPage': 'v1'}}));
    await assert.rejects(run(ctx.sheet), {code: 'half_page_required'});
    await writeFile(ctx.sheet, png(100, 100, {text: {'CourierMCP-HalfPage': 'v1'}}));
    await assert.rejects(run(ctx.sheet), {code: 'half_page_required'});
    await writeFile(ctx.sheet, markedSheet({Extra: 'x'}));
    await assert.rejects(run(ctx.sheet, {expectedSha256: ctx.sha}), {code: 'print_preview_tampered', notSent: true});
    await writeFile(ctx.sheet, markedSheet());
    await assert.rejects(run(ctx.sheet, {carrier: 'jd'}), {code: 'half_page_required'});
    await assert.rejects(run(ctx.sheet, {verifySlip: async () => { throw Object.assign(new Error('label_not_platform'), {code: 'label_not_platform', notSent: true}); }}), {code: 'label_not_platform'});
    assert.equal(cups.calls.length, 0);
    assert.equal(await new PrintJournal(ctx.dataDir).get(SF), null);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

function fakePs(handler) {
  const calls = [];
  const psRun = async (script, payload) => {
    const kind = script === PS_CHECK_A4 ? 'check' : script === PS_SPOOL_HALF_PAGE ? 'spool' : 'other';
    calls.push({kind, payload});
    return handler(kind, payload);
  };
  return {psRun, calls};
}

const psExit = code => Object.assign(new Error('powershell_failed'), {code});
const toWinPath = async file => `\\\\wsl.localhost\\Ubuntu${file.replace(/\//g, '\\')}`;

test('WSL2: printer without A4 is a4_paper_unsupported before submission; journal untouched', async () => {
  const ctx = await setup();
  try {
    const ps = fakePs(kind => { if (kind === 'check') throw psExit(23); return {stdout: 'Desk-1'}; });
    await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, pngPath: ctx.sheet, printer: 'Desk', wsl: true, psRun: ps.psRun, toWinPath, verifySlip: ctx.verifySlip}), {code: 'a4_paper_unsupported', notSent: true, retryable: true});
    assert.deepEqual(ps.calls.map(call => call.kind), ['check']);
    assert.equal(await new PrintJournal(ctx.dataDir).get(SF), null);
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('WSL2: an observed Windows JobId is recorded; no JobId is print_job_required', async () => {
  const ctx = await setup();
  try {
    const ok = fakePs(kind => (kind === 'check' ? {stdout: 'a4'} : {stdout: 'Desk-318'}));
    const done = await spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, pngPath: ctx.sheet, printer: 'Desk', wsl: true, psRun: ok.psRun, toWinPath, verifySlip: ctx.verifySlip});
    assert.deepEqual([done.printerJobId, done.backend], ['Desk-318', 'wsl_host']);
    const spool = ok.calls.find(call => call.kind === 'spool').payload;
    assert.equal(spool.printer, 'Desk');
    assert.ok(spool.winPath.startsWith('\\\\wsl.localhost\\'));
    assert.match(spool.docName, /^couriermcp-half-page-SF1688000002-[0-9a-f]{8}$/);

    for (const [waybillNo, handler] of [
      ['SF1688000005', kind => { if (kind === 'spool') throw psExit(24); return {stdout: 'a4'}; }],
      ['SF1688000006', kind => (kind === 'spool' ? {stdout: 'Desk-0'} : {stdout: 'a4'})],
      ['SF1688000007', kind => (kind === 'spool' ? {stdout: 'Other-5'} : {stdout: 'a4'})],
    ]) {
      const sheet = join(ctx.dataDir, `${waybillNo}-half-page.png`);
      await writeFile(sheet, markedSheet());
      const ps = fakePs(handler);
      await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo, pngPath: sheet, printer: 'Desk', wsl: true, psRun: ps.psRun, toWinPath, verifySlip: ctx.verifySlip}), {code: 'print_job_required'}, waybillNo);
      assert.equal((await new PrintJournal(ctx.dataDir).get(waybillNo)).state, 'print_uncertain');
    }
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});

test('WSL2: spool exits 21/22 (nothing submitted) roll the journal back; an unknown failure is print_uncertain', async () => {
  const ctx = await setup();
  try {
    const notSubmitted = fakePs(kind => { if (kind === 'spool') throw psExit(22); return {stdout: 'a4'}; });
    await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, pngPath: ctx.sheet, printer: 'Desk', wsl: true, psRun: notSubmitted.psRun, toWinPath, verifySlip: ctx.verifySlip}), {code: 'printer_missing', notSent: true});
    assert.equal(await new PrintJournal(ctx.dataDir).get(SF), null);

    const lateA4 = fakePs(kind => { if (kind === 'spool') throw psExit(23); return {stdout: 'a4'}; });
    await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, pngPath: ctx.sheet, printer: 'Desk', wsl: true, psRun: lateA4.psRun, toWinPath, verifySlip: ctx.verifySlip}), {code: 'a4_paper_unsupported', notSent: true});
    assert.equal(await new PrintJournal(ctx.dataDir).get(SF), null);

    const crashed = fakePs(kind => { if (kind === 'spool') throw psExit(1); return {stdout: 'a4'}; });
    await assert.rejects(spoolHalfPageA4({dataDir: ctx.dataDir, waybillNo: SF, pngPath: ctx.sheet, printer: 'Desk', wsl: true, psRun: crashed.psRun, toWinPath, verifySlip: ctx.verifySlip}), {code: 'print_uncertain'});
    assert.equal((await new PrintJournal(ctx.dataDir).get(SF)).state, 'print_uncertain');
  } finally {
    await rm(ctx.dataDir, {recursive: true, force: true});
  }
});
