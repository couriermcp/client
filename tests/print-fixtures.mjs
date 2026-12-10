import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import {crc32, deflateSync} from 'node:zlib';
import {runtimePaths} from '../src/core/paths.mjs';
import {isPythonCommand, resolvePython} from '../src/print/python.mjs';

const execFileAsync = promisify(execFile);

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

/** Minimal 8-bit grayscale PNG with optional tEXt chunks placed before (or after) IDAT. */
export function png(width, height, {text = {}, textAfterIdat = {}} = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const rows = Buffer.alloc((width + 1) * height, 0xff);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
  const tEXt = entries => Object.entries(entries).map(([key, value]) => chunk('tEXt', Buffer.from(`${key}\0${value}`, 'latin1')));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), ...tEXt(text), chunk('IDAT', deflateSync(rows)), ...tEXt(textAfterIdat), chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const markedSheet = (extra = {}) => png(2970, 2100, {text: {'CourierMCP-HalfPage': 'v1', ...extra}});

/** CUPS stand-in: lp queues `<printer>-N`, lpstat -W all -o lists the queue, python3 runs for real. */
export function fakeCups({printer = 'Desk', start = 7, lp = null, lpstat = null} = {}) {
  let next = start;
  const queue = [];
  const calls = [];
  const execImpl = async (cmd, args, options) => {
    calls.push([cmd, args]);
    if (cmd === 'lp') {
      if (lp) return lp(args, queue);
      const id = `${printer}-${next++}`;
      queue.push(id);
      return {stdout: `request id is ${id} (1 file(s))\n`};
    }
    if (cmd === 'lpstat') {
      if (lpstat) return lpstat(args, queue);
      if (args[0] === '-d') return {stdout: `system default destination: ${printer}\n`};
      return {stdout: queue.map(id => `${id}  owner  2048  Thu 10 Dec 2026`).join('\n')};
    }
    if (isPythonCommand(cmd)) return execFileAsync(cmd, args, options);
    throw new Error(`unexpected ${cmd}`);
  };
  return {execImpl, calls, queue, lpCalls: () => calls.filter(([cmd]) => cmd === 'lp').map(([, args]) => args)};
}

export async function hasPdfRaster() {
  if (!(await hasPython(['PIL', 'pypdf']))) return false;
  const py = await resolvePython();
  const probe = "import shutil,importlib.util,sys; sys.exit(0 if importlib.util.find_spec('pypdfium2') or shutil.which('pdftoppm') or shutil.which('sips') else 1)";
  try {
    await execFileAsync(py, ['-c', probe]);
    return true;
  } catch {
    return false;
  }
}

export async function hasPython(modules = ['PIL']) {
  const py = await resolvePython();
  try {
    await execFileAsync(py, ['-c', modules.map(name => `import ${name}`).join(';')]);
    return true;
  } catch {
    return false;
  }
}

/** A drawn SF-style cloud-print page: table grid, Code128 waybill, route QR. */
export function sfSlipPages(waybillNo, {extraText = '順豐速運'} = {}) {
  const lines = [
    {type: 'line', left: 2, top: 2, width: 96, height: 0},
    {type: 'line', left: 2, top: 40, width: 96, height: 0},
    {type: 'line', left: 2, top: 80, width: 96, height: 0},
    {type: 'line', left: 2, top: 2, width: 0, height: 120},
    {type: 'line', left: 98, top: 2, width: 0, height: 120},
  ];
  return [{
    page: {width: 100, height: 125},
    items: [
      ...lines,
      {type: 'text', left: 6, top: 6, width: 80, height: 8, value: extraText, fontSize: 12},
      {type: 'barcode', codeType: 'code128', left: 8, top: 14, width: 84, height: 18, value: waybillNo},
      {type: 'text', left: 8, top: 33, width: 84, height: 6, value: waybillNo, fontSize: 10},
      {type: 'rectangle', left: 6, top: 44, width: 40, height: 30, fill: true},
      {type: 'qrcode', left: 60, top: 44, width: 30, height: 30, value: `MMM={'k1':'852','k5':'${waybillNo}','k7':'a1b2c3d4'}`},
      {type: 'text', left: 6, top: 86, width: 88, height: 8, value: '收件人 陳大文 觀塘道 1 號', fontSize: 10},
    ],
  }];
}

const pyFloat = n => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/** sha256 of the sorted line geometry, as render-half-page.py's sf_grid computes it. */
export function sfGridHash(pages) {
  const items = pages[0].items.filter(item => item.type === 'line');
  const rows = items.map(item => ['left', 'top', 'width', 'height'].map(key => Number(item[key] || 0)));
  rows.sort((a, b) => {
    for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  });
  const text = `[${rows.map(row => `[${row.map(pyFloat).join(', ')}]`).join(', ')}]`;
  return createHash('sha256').update(text).digest('hex');
}

export async function trustSfGrid(dataDir, pages) {
  await writeFile(runtimePaths(dataDir).sfTrustedGridsFile, JSON.stringify({[sfGridHash(pages)]: []}), {mode: 0o600});
}

/** The SF label step's localOnly response body for these pages. */
export const sfLabelResponse = pages => () => new Response(JSON.stringify({success: true, obj: pages}), {headers: {'content-type': 'application/json'}});

// --- JD portal-shaped PDF: 100 mm square, one subset font with ToUnicode, three forms, no /Info ---

function utf16Hex(codePoint) {
  return codePoint.toString(16).toUpperCase().padStart(4, '0');
}

export function jdPortalPdf(waybillNo, {printTime = '2026-12-10 10:00'} = {}) {
  const lines = ['950616 www.jdl.com', `${waybillNo}-1-1-`, waybillNo, '打印序號 1/1', '託寄物 咖啡', '訂單號 123456789', `打印時間 ${printTime}`];
  const chars = [...new Set(lines.join(''))];
  const cid = new Map(chars.map((ch, index) => [ch, index + 1]));
  const hex = text => [...text].map(ch => cid.get(ch).toString(16).toUpperCase().padStart(4, '0')).join('');
  const cmapLines = chars.map(ch => `<${cid.get(ch).toString(16).toUpperCase().padStart(4, '0')}> <${utf16Hex(ch.codePointAt(0))}>`);
  const cmap = [
    '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def', '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def',
    '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange',
    `${cmapLines.length} beginbfchar`, ...cmapLines, 'endbfchar',
    'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end',
  ].join('\n');
  const size = 283.465;
  const text = lines.map((line, index) => `BT /F1 9 Tf 1 0 0 1 150 ${(260 - index * 14).toFixed(1)} Tm <${hex(line)}> Tj ET`).join('\n');
  const content = ['q 90 0 0 40 10 220 cm /X1 Do Q', 'q 90 0 0 40 10 150 cm /X2 Do Q', 'q 70 0 0 70 10 40 cm /X3 Do Q', text].join('\n');
  const form = '0 0 1 1 re f';
  const stream = (dict, body) => `<< ${dict} /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size} ${size}] /Resources << /Font << /F1 4 0 R >> /XObject << /X1 8 0 R /X2 9 0 R /X3 10 0 R >> >> /Contents 7 0 R >>`,
    '<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+SimHei /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 6 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+SimHei /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 11 0 R /DW 1000 /CIDToGIDMap /Identity >>',
    stream('', cmap),
    stream('', content),
    stream('/Type /XObject /Subtype /Form /BBox [0 0 1 1]', form),
    stream('/Type /XObject /Subtype /Form /BBox [0 0 1 1]', form),
    stream('/Type /XObject /Subtype /Form /BBox [0 0 1 1]', form),
    '<< /Type /FontDescriptor /FontName /ABCDEF+SimHei /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>',
  ];
  // Content streams carry only ASCII; the CMap is ASCII hex. Build as latin1.
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
