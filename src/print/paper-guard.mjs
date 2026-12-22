import {execFile} from 'node:child_process';
import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {chmod, mkdir, readFile, writeFile} from 'node:fs/promises';
import {basename, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {atomicWriteJson} from '../core/config-store.mjs';
import {withLocalLockRetry} from '../core/locks.mjs';
import {runtimePaths} from '../core/paths.mjs';
import {resolvePython} from './python.mjs';

const execFileAsync = promisify(execFile);

export const EXPECTED_SHEET_WIDTH = 2970;
export const EXPECTED_SHEET_HEIGHT = 2100;
export const HALF_PAGE_KEY = 'CourierMCP-HalfPage';
export const HALF_PAGE_VALUE = 'v1';
export const SLIP_KEY = 'CourierMCP-Slip';
const RAW_RENDER_SCRIPT = fileURLToPath(new URL('./render-half-page.py', import.meta.url));
export const RENDER_SCRIPT = RAW_RENDER_SCRIPT.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
export const PRINT_PREVIEW_TTL_MS = 24 * 3600 * 1000;
export const SHEET_NAME_RE = /^((?:SF|JD)[A-Z0-9]{8,20})-half-page\.png$/;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PREVIEW_PREFIX = 'pp1';

export const codeError = (code, extra = {}) => Object.assign(new Error(code), {code, ...extra});

/**
 * Verifies a PNG buffer strictly matches the A4 landscape half-page contract (2970x2100 px).
 */
export function assertHalfPagePngBuffer(pngBuf) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 24) throw codeError('invalid_png_buffer');
  if (!pngBuf.subarray(0, 8).equals(PNG_SIGNATURE)) throw Object.assign(new Error('not_a_png'), {code: 'invalid_png_buffer'});
  const width = pngBuf.readUInt32BE(16);
  const height = pngBuf.readUInt32BE(20);
  if (width !== EXPECTED_SHEET_WIDTH || height !== EXPECTED_SHEET_HEIGHT) {
    throw Object.assign(new Error(`half_page_dimension_mismatch:${width}x${height}`), {code: 'half_page_dimension_mismatch'});
  }
  return {width, height};
}

/** tEXt chunks that precede the first IDAT (later ones are ignored on purpose). */
export function pngTextChunks(buf) {
  const out = {};
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return out;
  for (let at = 8; at + 8 <= buf.length;) {
    const size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (type === 'IDAT' || type === 'IEND' || at + 12 + size > buf.length) break;
    if (type === 'tEXt') {
      const body = buf.subarray(at + 8, at + 8 + size);
      const nul = body.indexOf(0);
      if (nul > 0) {
        const key = body.toString('latin1', 0, nul);
        if (!(key in out)) out[key] = body.toString('latin1', nul + 1);
      }
    }
    at += 12 + size;
  }
  return out;
}

export function hasHalfPageMark(buf) {
  try {
    assertHalfPagePngBuffer(buf);
  } catch {
    return false;
  }
  return pngTextChunks(buf)[HALF_PAGE_KEY] === HALF_PAGE_VALUE;
}

export const sha256Hex = data => createHash('sha256').update(data).digest('hex');

// Carrier waybill numbers only: blocks "null"/"undefined" collisions and any
// path tricks before a waybill becomes a journal key or a file name.
export const WAYBILL_RE = /^[A-Z0-9]{10,20}$/;

export function assertWaybill(waybillNo) {
  if (typeof waybillNo !== 'string' || !WAYBILL_RE.test(waybillNo)) throw codeError('invalid_waybill');
  return waybillNo;
}

/** Rebuilds the sheet's left half from the platform source beside it (render-half-page.py --verify-sheet). */
export async function verifySlipWithRenderer({file, id, carrier, execImpl = execFileAsync, python = null, imageCacheDir = null, trustedGridsFile = null}) {
  const py = python || (await resolvePython({execImpl}));
  const args = [RENDER_SCRIPT, '--verify-sheet', file, '--id', id, '--carrier', carrier];
  if (imageCacheDir) args.push('--image-cache', imageCacheDir);
  if (trustedGridsFile) args.push('--trusted-grids', trustedGridsFile);
  let stdout;
  try {
    ({stdout} = await execImpl(py, args, {timeout: 120000, maxBuffer: 1024 * 1024, windowsHide: true}));
  } catch (err) {
    const reported = String(err?.stderr || '').trim().split('\n').pop();
    throw codeError(reported === 'half_page_required' ? 'half_page_required' : 'label_not_platform', {notSent: true});
  }
  const result = JSON.parse(String(stdout || '{}'));
  if (result.verified !== true || result.waybillNo !== id) throw codeError('label_not_platform', {notSent: true});
  return result;
}

/**
 * The only sheet that may reach paper: `<WAYBILL>-half-page.png`, 2970x2100,
 * carrying the CourierMCP-HalfPage mark, byte-identical to the previewed sheet
 * (SHA-256), whose left half rebuilds pixel for pixel from the platform label
 * beside it and is inked. Every refusal is notSent: nothing was spooled.
 */
export async function assertHalfPageSheet(file, {id, carrier, expectedSha256 = null, verifySlip = verifySlipWithRenderer, read = readFile, ...verifyOptions} = {}) {
  const name = typeof file === 'string' ? basename(file).match(SHEET_NAME_RE) : null;
  if (!name || (id && name[1] !== id)) throw codeError('half_page_required', {notSent: true});
  const waybillNo = name[1];
  const expectedCarrier = waybillNo.startsWith('SF') ? 'sf' : 'jd';
  if (carrier && carrier !== expectedCarrier) throw codeError('half_page_required', {notSent: true});
  let bytes;
  try {
    bytes = await read(file);
  } catch {
    throw codeError('half_page_required', {notSent: true});
  }
  if (!hasHalfPageMark(bytes)) throw codeError('half_page_required', {notSent: true});
  const sheetSha256 = sha256Hex(bytes);
  if (expectedSha256 != null && sheetSha256 !== expectedSha256) throw codeError('print_preview_tampered', {notSent: true});
  await verifySlip({file, id: waybillNo, carrier: expectedCarrier, ...verifyOptions});
  return {waybillNo, carrier: expectedCarrier, sheetSha256, bytes: bytes.length};
}

// --- printPreviewId: 24h, HMAC-SHA256 under a local 0600 key, single use ---

async function previewKey(dataDir) {
  const file = runtimePaths(dataDir).printPreviewKeyFile;
  try {
    const key = Buffer.from((await readFile(file, 'utf8')).trim(), 'base64');
    if (key.length === 32) return key;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  await mkdir(dirname(file), {recursive: true, mode: 0o700});
  const key = randomBytes(32);
  try {
    await writeFile(file, key.toString('base64'), {mode: 0o600, flag: 'wx'});
  } catch (err) {
    if (err?.code === 'EEXIST') return previewKey(dataDir);
    throw err;
  }
  await chmod(file, 0o600).catch(() => {});
  return key;
}

const PREVIEW_FIELDS = ['kind', 'waybillNo', 'carrier', 'sheetSha256', 'textFit', 'textPt', 'textLinesOmitted', 'labelSource', 'createdAt', 'expiresAt'];

export async function issuePrintPreviewId(dataDir, fields, {now = Date.now(), ttlMs = PRINT_PREVIEW_TTL_MS} = {}) {
  assertWaybill(fields.waybillNo);
  if (!/^[0-9a-f]{64}$/.test(fields.sheetSha256 || '')) throw codeError('print_preview_invalid');
  const payload = {
    kind: 'print',
    waybillNo: fields.waybillNo,
    carrier: fields.carrier,
    sheetSha256: fields.sheetSha256,
    textFit: fields.textFit,
    textPt: fields.textPt,
    textLinesOmitted: fields.textLinesOmitted || 0,
    labelSource: fields.labelSource || 'fresh',
    createdAt: now,
    expiresAt: now + ttlMs,
    nonce: randomBytes(9).toString('base64url'),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = createHmac('sha256', await previewKey(dataDir)).update(`${PREVIEW_PREFIX}.${body}`).digest('base64url');
  return {printPreviewId: `${PREVIEW_PREFIX}.${body}.${mac}`, payload};
}

export async function verifyPrintPreviewId(dataDir, printPreviewId, {now = Date.now()} = {}) {
  const parts = typeof printPreviewId === 'string' ? printPreviewId.split('.') : [];
  if (parts.length !== 3 || parts[0] !== PREVIEW_PREFIX) throw codeError('print_preview_invalid');
  const expected = createHmac('sha256', await previewKey(dataDir)).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw codeError('print_preview_tampered');
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw codeError('print_preview_invalid');
  }
  if (payload?.kind !== 'print' || PREVIEW_FIELDS.some(field => !(field in payload))) throw codeError('print_preview_invalid');
  if (!(now < payload.expiresAt)) throw codeError('print_preview_expired');
  const ledger = await readLedger(dataDir);
  if (ledger.used[payload.nonce]) throw codeError('print_preview_used');
  return payload;
}

async function readLedger(dataDir) {
  try {
    const state = JSON.parse(await readFile(runtimePaths(dataDir).printPreviewLedgerFile, 'utf8'));
    return {used: state.used || {}};
  } catch (err) {
    if (err?.code === 'ENOENT') return {used: {}};
    throw err;
  }
}

/** Marks a preview used; a second print of the same preview is print_preview_used. */
export async function consumePrintPreview(dataDir, payload, {now = Date.now()} = {}) {
  return withLocalLockRetry(dataDir, 'print-previews', async () => {
    const ledger = await readLedger(dataDir);
    if (ledger.used[payload.nonce]) throw codeError('print_preview_used');
    for (const [nonce, expiresAt] of Object.entries(ledger.used)) if (expiresAt <= now) delete ledger.used[nonce];
    ledger.used[payload.nonce] = payload.expiresAt;
    await atomicWriteJson(runtimePaths(dataDir).printPreviewLedgerFile, ledger, 0o600);
  });
}

/** A truncated packing list prints only with an exact acknowledgement of the omitted line count. */
export function assertTruncationAcknowledged(payload, acknowledgeTruncatedLines) {
  if (payload.textFit !== 'truncated') return;
  if (acknowledgeTruncatedLines !== payload.textLinesOmitted) {
    throw codeError('truncated_ack_required', {textLinesOmitted: payload.textLinesOmitted, notSent: true});
  }
}

const entryState = entry => entry?.state || (entry ? 'printed' : null);

/**
 * Local per-waybill two-phase print journal preventing duplicate physical sheets:
 * `printing` is written BEFORE the sheet is sent to the OS spooler and
 * `printed` after. A crash in between leaves `printing`, which recover()
 * turns into `print_uncertain`; that only prints again with allowReprint.
 */
export class PrintJournal {
  constructor(dataDir) {
    this.file = runtimePaths(dataDir).printJournalFile;
  }

  async load() {
    try {
      const state = JSON.parse(await readFile(this.file, 'utf8'));
      return {...state, printed: state.printed || {}};
    } catch (err) {
      if (err?.code === 'ENOENT') return {printed: {}};
      throw err;
    }
  }

  async save(state) {
    await atomicWriteJson(this.file, state, 0o600);
  }

  async get(waybillNo) {
    const entry = (await this.load()).printed[waybillNo] || null;
    return entry ? {...entry, state: entryState(entry)} : null;
  }

  async assertCanPrint(waybillNo, {allowReprint = false} = {}) {
    const prev = await this.get(waybillNo);
    if (prev && !allowReprint) {
      const code = prev.state === 'printed' ? 'already_printed' : 'print_uncertain';
      throw Object.assign(new Error(`${code}:${waybillNo}`), {code, previous: prev});
    }
    return prev || null;
  }

  async beginPrinting(waybillNo, {allowReprint = false, meta = {}} = {}) {
    assertWaybill(waybillNo);
    await this.assertCanPrint(waybillNo, {allowReprint});
    const state = await this.load();
    const prev = state.printed[waybillNo];
    state.printed[waybillNo] = {
      ...meta, waybillNo, state: 'printing', startedAt: new Date().toISOString(), attempts: (prev?.attempts || (prev ? 1 : 0)) + 1,
      ...(prev ? {previous: {state: entryState(prev), printedAt: prev.printedAt || null}} : {}),
    };
    await this.save(state);
    return state.printed[waybillNo];
  }

  async markPrinted(waybillNo, meta = {}) {
    const state = await this.load();
    state.printed[waybillNo] = {...state.printed[waybillNo], ...meta, waybillNo, state: 'printed', printedAt: new Date().toISOString()};
    await this.save(state);
    return state.printed[waybillNo];
  }

  async markUncertain(waybillNo, error) {
    const state = await this.load();
    state.printed[waybillNo] = {...state.printed[waybillNo], waybillNo, state: 'print_uncertain', error: error || null};
    await this.save(state);
    return state.printed[waybillNo];
  }

  /** Undo a `printing` entry when the spooler provably never received the sheet (notSent). */
  async abandon(waybillNo) {
    const state = await this.load();
    const entry = state.printed[waybillNo];
    if (entry?.state !== 'printing') return;
    if (entry.previous?.state) state.printed[waybillNo] = {...entry, state: entry.previous.state, printedAt: entry.previous.printedAt, error: null};
    else delete state.printed[waybillNo];
    await this.save(state);
  }

  async recover() {
    const state = await this.load();
    const changed = [];
    for (const [waybillNo, entry] of Object.entries(state.printed)) {
      if (entry?.state === 'printing') {
        state.printed[waybillNo] = {...entry, state: 'print_uncertain', error: 'interrupted_while_printing'};
        changed.push(waybillNo);
      }
    }
    if (changed.length) await this.save(state);
    return changed;
  }

  async recordPrinted(waybillNo, meta = {}) {
    return this.markPrinted(waybillNo, meta);
  }
}
