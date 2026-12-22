import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {atomicWriteJson} from '../core/config-store.mjs';
import {runtimePaths} from '../core/paths.mjs';
import {extractCaretSfPointCode, normalizeSfPointCode, stripSfAddressDecorators} from '../core/sf-points-guard.mjs';
import {
  PRINT_PREVIEW_TTL_MS,
  PrintJournal,
  RENDER_SCRIPT,
  assertTruncationAcknowledged,
  assertWaybill,
  codeError,
  consumePrintPreview,
  issuePrintPreviewId,
  verifyPrintPreviewId,
  verifySlipWithRenderer,
} from './paper-guard.mjs';
import {defaultPsRun, detectDefaultPrinter, isWslEnvironment, spoolHalfPageA4} from './spooler.mjs';
import {resolvePython} from './python.mjs';

const execFileAsync = promisify(execFile);

export {RENDER_SCRIPT};
export const LABEL_CACHE_TTL_MS = 7 * 86400000;
export const THUMBNAIL_MAX_BYTES = 180 * 1024;
const READY_CACHE_MS = 60000;
const MAX_LINE = 80;

const PRE_SEND_ERROR_CODES = new Set([
  'no_printer',
  'a4_paper_unsupported',
  'printer_missing',
  'sheet_missing',
  'half_page_required',
  'label_not_platform',
  'print_preview_tampered',
  'waybill_cancelled',
  'truncated_ack_required',
  'already_printed',
  'lock_busy',
]);

const THUMBNAIL_PY = [
  'import base64, io, sys',
  'from PIL import Image',
  'img = Image.open(sys.argv[1])',
  'limit = int(sys.argv[2])',
  'resample = Image.Resampling.LANCZOS if hasattr(Image, "Resampling") else Image.LANCZOS',
  'out = None',
  'for width in (1000, 800, 640, 480):',
  '    resized = img if img.width <= width else img.resize((width, max(1, int(img.height * width / img.width))), resample)',
  '    buf = io.BytesIO()',
  '    resized.save(buf, format="PNG", optimize=True)',
  '    data = buf.getvalue()',
  '    if len(data) <= limit:',
  '        out = data',
  '        break',
  'if out is None:',
  '    sys.stderr.write("thumbnail_too_large\\n")',
  '    sys.exit(2)',
  'sys.stdout.write(base64.b64encode(out).decode("ascii"))',
].join('\n');

const clip = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_LINE);

/** packing.json for render-half-page.py. Paper only: this never leaves the PC. */
export function packingSpec({waybillNo, reference = null, items = [], recipient = null, remark = null, shopName = '', sender = null, stickerCode = null, checkboxItems = false}) {
  const lines = (Array.isArray(items) ? items : []).slice(0, 40).map(item => {
    if (typeof item === 'string') return clip(item);
    const qty = Number.isInteger(item?.qty) ? ` × ${item.qty}` : '';
    return clip(`${item?.name || ''}${qty}`);
  }).filter(Boolean);
  const pt = recipient?.pickupPoint && typeof recipient.pickupPoint === 'object' ? recipient.pickupPoint : null;
  const ptCode = pt?.serviceCode || normalizeSfPointCode(recipient?.pickupPointCode) || extractCaretSfPointCode(recipient?.address);
  const ptName = pt?.name || '';
  const cleanAddr = recipient?.address ? stripSfAddressDecorators(recipient.address) : (pt?.address || '');
  const recipientLines = recipient ? [
    clip([recipient.name, recipient.phone || recipient.mobile].filter(Boolean).join('  ')),
    ...(ptCode ? [clip(`自取點：${ptCode}${ptName ? ` ${ptName}` : ''}`)] : []),
    clip(pt?.hkDistrict18 || recipient.district || ''),
    clip(cleanAddr),
  ].filter(Boolean) : [];
  const senderLines = sender && typeof sender === 'object' ? [
    clip([sender.name, sender.phone].filter(Boolean).join('  ')),
    clip(sender.address || ''),
  ].filter(Boolean) : [];
  return {
    title: clip(shopName ? `${shopName} 出貨單 / Packing slip` : '出貨單 / Packing slip'),
    ...(stickerCode ? {stickerCode: clip(stickerCode)} : {}),
    ...(checkboxItems ? {checkboxItems: true, largePrint: true} : {}),
    reference: reference ? clip(reference) : null,
    waybillNo,
    items: lines,
    ...(senderLines.length ? {senderLines} : {}),
    ...(recipientLines.length ? {recipientLines} : {}),
    ...(remark ? {remark: clip(remark)} : {}),
  };
}

async function purgeDir(dir, now, ttlMs) {
  let names = [];
  try {
    names = await readdir(dir, {withFileTypes: true});
  } catch (err) {
    if (err?.code === 'ENOENT') return 0;
    throw err;
  }
  let removed = 0;
  for (const entry of names) {
    if (!entry.isFile()) continue;
    const file = join(dir, entry.name);
    try {
      if (now - (await stat(file)).mtimeMs > ttlMs) {
        await rm(file, {force: true});
        removed += 1;
      }
    } catch { /* raced with another purge */ }
  }
  return removed;
}

async function purgePreviewDirs(root, now, ttlMs = PRINT_PREVIEW_TTL_MS) {
  const base = join(root, 'print-previews');
  let entries = [];
  try {
    entries = await readdir(base, {withFileTypes: true});
  } catch (err) {
    if (err?.code === 'ENOENT') return 0;
    throw err;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(base, entry.name);
    try {
      if (now - (await stat(dir)).mtimeMs > ttlMs) {
        await rm(dir, {recursive: true, force: true});
        removed += 1;
      }
    } catch { /* raced */ }
  }
  return removed;
}

/** Drops cached labels, sheets and images older than the TTL (top level and the sf/jd/images subfolders). */
export async function purgeLabelCache(dir, {now = Date.now(), ttlMs = LABEL_CACHE_TTL_MS} = {}) {
  let removed = await purgeDir(dir, now, ttlMs);
  for (const sub of ['sf', 'jd', 'images']) removed += await purgeDir(join(dir, sub), now, ttlMs);
  return removed;
}

async function writePrivate(file, data) {
  await writeFile(file, data, {mode: 0o600});
  await chmod(file, 0o600).catch(() => {});
}

async function copyPrivate(src, dest) {
  await copyFile(src, dest);
  await chmod(dest, 0o600).catch(() => {});
}

export const carrierOf = waybillNo => (String(waybillNo).startsWith('JD') ? 'jd' : 'sf');

export function previewDirForId(dataDir, printPreviewId) {
  const safeId = createHash('sha256').update(String(printPreviewId)).digest('hex').slice(0, 24);
  return join(runtimePaths(dataDir).root, 'print-previews', safeId);
}

async function readPreviewMeta(dataDir, printPreviewId) {
  try {
    const file = join(previewDirForId(dataDir, printPreviewId), 'meta.json');
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    return null;
  }
}

async function writePreviewMeta(dataDir, printPreviewId, meta) {
  const dir = previewDirForId(dataDir, printPreviewId);
  await mkdir(dir, {recursive: true, mode: 0o700});
  await atomicWriteJson(join(dir, 'meta.json'), meta, 0o600);
}

export function sheetFiles(dataDir, carrier, waybillNo) {
  assertWaybill(waybillNo);
  const paths = runtimePaths(dataDir);
  const dir = carrier === 'jd' ? paths.labelCacheJdDir : paths.labelCacheSfDir;
  return {
    dir,
    pages: join(dir, `${waybillNo}-pages.json`),
    label: join(dir, carrier === 'jd' ? `${waybillNo}-label.pdf` : `${waybillNo}-label.png`),
    packing: join(dir, `${waybillNo}-packing.json`),
    sheet: join(dir, `${waybillNo}-half-page.png`),
  };
}

/** Runs render-half-page.py; a refusal becomes its stderr code, always notSent. */
export async function runRenderer(args, {execImpl = execFileAsync, python = null} = {}) {
  const py = python || (await resolvePython({execImpl}));
  let stdout;
  try {
    ({stdout} = await execImpl(py, [RENDER_SCRIPT, ...args], {
      timeout: 180000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'},
    }));
  } catch (err) {
    const reported = String(err?.stderr || '').trim().split('\n').pop();
    throw codeError(/^[a-z][a-z0-9_]{2,60}$/.test(reported || '') ? reported : 'label_unavailable', {notSent: true});
  }
  try {
    return JSON.parse(String(stdout || '{}'));
  } catch {
    throw codeError('label_unavailable', {notSent: true});
  }
}

/** Resizes a rendered 2970x2100 PNG down to <= maxBytes (trying 1000, 800, 640, 480 px width via Pillow). */
export async function renderThumbnailPng(pngPath, {execImpl = execFileAsync, python = null, maxBytes = THUMBNAIL_MAX_BYTES} = {}) {
  try {
    const py = python || (await resolvePython({execImpl}));
    const {stdout} = await execImpl(py, ['-c', THUMBNAIL_PY, pngPath, String(maxBytes)], {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'},
    });
    const b64 = String(stdout || '').trim();
    if (!b64) return {thumbnailOmittedReason: 'pillow_unavailable'};
    const bytes = Buffer.from(b64, 'base64').length;
    if (!bytes || bytes > maxBytes) return {thumbnailOmittedReason: 'too_large'};
    return {
      thumbnailPngBase64: b64,
      thumbnailBytes: bytes,
      thumbnailMimeType: 'image/png',
    };
  } catch (err) {
    if (String(err?.stderr || '').includes('thumbnail_too_large')) {
      return {thumbnailOmittedReason: 'too_large'};
    }
    return {thumbnailOmittedReason: 'pillow_unavailable'};
  }
}

/**
 * The real half-page A4 printer for SF and JD: the platform label on the left
 * half (SF cloud-print pages rendered natively, JD portal PDF fitted to the
 * half), the packing slip on the right, spooled through the two-phase journal.
 *
 * - labelPreview(job): builds an isolated sheet and returns a 24h printPreviewId (+ optional resized thumbnail).
 * - labelPrint({printPreviewId, printer, acknowledgeTruncatedLines, allowReprint}): prints exactly that sheet,
 *   consuming the preview ONLY after spooling succeeds or enters print_uncertain, and replaying idempotently on retry.
 * - print(job): unattended print; a truncated slip is truncated_ack_required.
 */
export function createHalfPagePrinter({
  dataDir,
  engine,
  execImpl = execFileAsync,
  wsl = isWslEnvironment(),
  now = () => Date.now(),
  python = null,
  jdPortal = null,
  psRun = defaultPsRun,
  verifySlip = null,
}) {
  const paths = runtimePaths(dataDir);
  const journal = new PrintJournal(dataDir);
  let readyCache = null;
  const portal = () => jdPortal || engine.jdPortalChannel();
  const slipVerifier = verifySlip || (options => verifySlipWithRenderer({
    ...options, execImpl, python, imageCacheDir: paths.labelImageCacheDir, trustedGridsFile: paths.sfTrustedGridsFile,
  }));

  async function targetPrinter(config) {
    return config.printer?.name || (await detectDefaultPrinter({execImpl, wsl, psRun}));
  }

  async function assertNotCancelled(waybillNo) {
    const job = await engine?.safety?.findJobByWaybill?.(waybillNo);
    if (job?.state === 'cancelled') {
      throw codeError('waybill_cancelled', {notSent: true, waybillNo});
    }
  }

  async function prepareSheet({
    carrier,
    waybillNo,
    appointmentNo = null,
    items = [],
    packingListText = null,
    recipient = null,
    reference = null,
    remark = null,
    shopName = null,
    sender = null,
    stickerCode = null,
    checkboxItems = false,
    freshLabel = true,
  }) {
    assertWaybill(waybillNo);
    if (carrier !== 'sf' && carrier !== 'jd') throw codeError('unsupported_carrier', {notSent: true});
    if (carrierOf(waybillNo) !== carrier) throw codeError('invalid_waybill', {notSent: true});
    await assertNotCancelled(waybillNo);
    const config = await engine.getConfig();
    const files = sheetFiles(dataDir, carrier, waybillNo);
    await mkdir(files.dir, {recursive: true, mode: 0o700});
    await mkdir(paths.labelImageCacheDir, {recursive: true, mode: 0o700});
    await purgeLabelCache(paths.labelCacheDir, {now: now()});
    await purgePreviewDirs(paths.root, now()).catch(() => {});
    const common = ['--image-cache', paths.labelImageCacheDir, '--trusted-grids', paths.sfTrustedGridsFile];

    let labelSource;
    if (carrier === 'sf') {
      const label = await engine.fetchSfLabel({appointmentNo, waybillNo});
      if (label.state !== 'label_ready') throw codeError(label.reason || 'label_unavailable', {notSent: true});
      await writePrivate(files.pages, JSON.stringify({pages: label.pages}));
      await runRenderer(['--render-pages', files.pages, '--out', files.label, '--image-cache', paths.labelImageCacheDir], {execImpl, python});
      labelSource = 'sf.cloud_print';
    } else {
      const label = await portal().fetchLabel({waybillNo, freshLabel});
      if (label?.state !== 'label_ready') throw codeError(label?.state || 'label_unavailable', {notSent: true});
      labelSource = label.labelSource === 'reused' ? 'reused' : 'jd.portal';
    }

    const args = ['--carrier', carrier, '--label', files.label, '--out', files.sheet];
    if (typeof packingListText === 'string') {
      args.push('--text', packingListText);
    } else {
      await writePrivate(files.packing, JSON.stringify(packingSpec({
        waybillNo,
        reference,
        items,
        recipient,
        remark,
        shopName: shopName || config.shopName,
        sender,
        stickerCode,
        checkboxItems,
      })));
      args.push('--packing', files.packing);
    }
    args.push(...common);
    if (carrier === 'sf') args.push('--pages', files.pages);

    const meta = await runRenderer(args, {execImpl, python});
    if (meta.ok !== true || meta.waybillNo !== waybillNo || !/^[0-9a-f]{64}$/.test(meta.sheetSha256 || '')) throw codeError('label_not_platform', {notSent: true});
    return {
      carrier, waybillNo, files, sheet: files.sheet, sheetSha256: meta.sheetSha256, labelSource,
      textFit: meta.textFit || 'none', textPt: meta.textPt ?? null, textLinesOmitted: meta.textLinesOmitted || 0,
      labelPlacement: meta.labelPlacement || null, extraPages: meta.extraPages || 0,
    };
  }

  async function isolatePreviewSheet(printPreviewId, prepared) {
    const dir = previewDirForId(dataDir, printPreviewId);
    await mkdir(dir, {recursive: true, mode: 0o700});
    const isolatedSheet = join(dir, `${prepared.waybillNo}-half-page.png`);
    await copyPrivate(prepared.sheet, isolatedSheet);
    if (prepared.carrier === 'sf') {
      await copyPrivate(prepared.files.label, join(dir, `${prepared.waybillNo}-label.png`));
      await copyPrivate(prepared.files.pages, join(dir, `${prepared.waybillNo}-pages.json`));
    } else {
      await copyPrivate(prepared.files.label, join(dir, `${prepared.waybillNo}-label.pdf`));
    }
    await writePreviewMeta(dataDir, printPreviewId, {
      printPreviewId,
      carrier: prepared.carrier,
      waybillNo: prepared.waybillNo,
      sheet: isolatedSheet,
      sheetSha256: prepared.sheetSha256,
      labelSource: prepared.labelSource,
      textFit: prepared.textFit,
      textPt: prepared.textPt,
      textLinesOmitted: prepared.textLinesOmitted,
      printResult: null,
    });
    return isolatedSheet;
  }

  async function spool(prepared, {allowReprint, printerOverride = null}) {
    const config = await engine.getConfig();
    const record = await spoolHalfPageA4({
      dataDir,
      waybillNo: prepared.waybillNo,
      carrier: prepared.carrier,
      pngPath: prepared.sheet,
      expectedSha256: prepared.sheetSha256,
      printer: printerOverride || config.printer?.name || null,
      allowReprint,
      execImpl,
      wsl,
      psRun,
      verifySlip: slipVerifier,
    });
    return {
      printed: true,
      waybillNo: prepared.waybillNo,
      carrier: prepared.carrier,
      printer: record.printer,
      printerJobId: record.printerJobId,
      printedAt: record.printedAt,
      sheetSha256: prepared.sheetSha256,
    };
  }

  return {
    async ready() {
      if (readyCache && now() - readyCache.at < READY_CACHE_MS) return readyCache.ok;
      let ok = false;
      try {
        const config = await engine.getConfig();
        if ((config.printer?.paperMode || 'half_a4') === 'half_a4' && (await targetPrinter(config))) {
          const py = python || (await resolvePython({execImpl}));
          await execImpl(py, ['-c', 'import PIL'], {windowsHide: true});
          ok = true;
        }
      } catch {
        ok = false;
      }
      readyCache = {at: now(), ok};
      return ok;
    },

    async labelPreview(job) {
      const prepared = await prepareSheet(job);
      const {printPreviewId, payload} = await issuePrintPreviewId(dataDir, prepared, {now: now()});
      const isolatedSheet = await isolatePreviewSheet(printPreviewId, prepared);
      const includeThumbnail = job?.includeThumbnail !== false;
      const thumb = includeThumbnail
        ? await renderThumbnailPng(isolatedSheet, {execImpl, python})
        : {thumbnailOmittedReason: 'disabled'};
      return {
        state: 'label_preview',
        printPreviewId,
        expiresAt: new Date(payload.expiresAt).toISOString(),
        carrier: prepared.carrier,
        waybillNo: prepared.waybillNo,
        sheet: isolatedSheet,
        sheetSha256: prepared.sheetSha256,
        labelSource: prepared.labelSource,
        textFit: prepared.textFit,
        textPt: prepared.textPt,
        textLinesOmitted: prepared.textLinesOmitted,
        ...thumb,
        ...(prepared.textFit === 'truncated' ? {needs: 'acknowledgeTruncatedLines', note: `+未印 ${prepared.textLinesOmitted} 行`} : {}),
      };
    },

    async labelPrint({printPreviewId, printer = null, acknowledgeTruncatedLines = null, allowReprint = false} = {}) {
      let payload;
      try {
        payload = await verifyPrintPreviewId(dataDir, printPreviewId, {now: now()});
      } catch (err) {
        if (err?.code === 'print_preview_used' && !allowReprint) {
          const existing = await readPreviewMeta(dataDir, printPreviewId);
          if (existing?.printPreviewId === printPreviewId && existing?.printResult?.printed === true) {
            return {...existing.printResult, replayed: true};
          }
        }
        throw err;
      }

      await assertNotCancelled(payload.waybillNo);
      assertTruncationAcknowledged(payload, acknowledgeTruncatedLines);
      await journal.assertCanPrint(payload.waybillNo, {allowReprint});

      const meta = await readPreviewMeta(dataDir, printPreviewId);
      let sheet;
      if (meta?.sheet) {
        try {
          await stat(meta.sheet);
        } catch {
          throw codeError('sheet_missing', {notSent: true});
        }
        sheet = meta.sheet;
      } else {
        sheet = sheetFiles(dataDir, payload.carrier, payload.waybillNo).sheet;
      }

      // Never consume printPreviewId before spool(): pre-send failures keep the preview valid for retry.
      try {
        const result = await spool(
          {carrier: payload.carrier, waybillNo: payload.waybillNo, sheet, sheetSha256: payload.sheetSha256},
          {allowReprint, printerOverride: printer},
        );
        await writePreviewMeta(dataDir, printPreviewId, {
          ...(meta || {printPreviewId, carrier: payload.carrier, waybillNo: payload.waybillNo, sheet, sheetSha256: payload.sheetSha256}),
          printResult: result,
        }).catch(() => {});
        await consumePrintPreview(dataDir, payload, {now: now()});
        return result;
      } catch (err) {
        const isPreSend = err?.notSent === true || PRE_SEND_ERROR_CODES.has(err?.code);
        if (!isPreSend) {
          // Spooler may have received the job (print_uncertain / print_job_required): consume to prevent blind retry.
          await consumePrintPreview(dataDir, payload, {now: now()}).catch(() => {});
        }
        throw err;
      }
    },

    async print({carrier, waybillNo, appointmentNo = null, items = [], packingListText = null, recipient = null, reference = null, remark = null, allowReprint = false, freshLabel}) {
      const resolved = carrier || carrierOf(waybillNo);
      assertWaybill(waybillNo);
      // JD logs every portal label fetch as a print: never fetch for an already-journaled waybill.
      await journal.assertCanPrint(waybillNo, {allowReprint});
      let prepared;
      try {
        prepared = await prepareSheet({carrier: resolved, waybillNo, appointmentNo, items, packingListText, recipient, reference, remark, freshLabel: freshLabel ?? resolved !== 'jd'});
      } catch (err) {
        if (err?.notSent) return {printed: false, reason: err.code || 'label_unavailable'};
        throw err;
      }
      if (prepared.textFit === 'truncated') return {printed: false, reason: 'truncated_ack_required', textLinesOmitted: prepared.textLinesOmitted};
      return spool(prepared, {allowReprint});
    },
  };
}
