import {execFile, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {platform, release} from 'node:os';
import {promisify} from 'node:util';
import {withLocalLock} from '../core/locks.mjs';
import {PrintJournal, assertHalfPageSheet, codeError} from './paper-guard.mjs';

const execFileAsync = promisify(execFile);

export function isWslEnvironment({os = platform(), kernel = release(), env = process.env} = {}) {
  if (os !== 'linux') return false;
  return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) || /microsoft|wsl/i.test(kernel);
}

export function isNativeWindows({os = platform()} = {}) {
  return os === 'win32';
}

const PS_PRELUDE = `$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$cfg = ([Console]::In.ReadToEnd() | ConvertFrom-Json)`;

export const PS_DEFAULT_PRINTER = `${PS_PRELUDE}
$p = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Default -eq $true } | Select-Object -First 1 -ExpandProperty Name
if (-not $p) { exit 2 }
[Console]::Out.Write($p.Trim())`;

// Exit 20: no such printer. Exit 23: the driver lists no A4 paper size.
const PS_FIND_A4 = `
Add-Type -AssemblyName System.Drawing
$doc = [System.Drawing.Printing.PrintDocument]::new()
$doc.PrinterSettings.PrinterName = [string]$cfg.printer
if (-not $doc.PrinterSettings.IsValid) { exit 20 }
$a4 = $null
foreach ($ps in $doc.PrinterSettings.PaperSizes) { if ($ps.Kind -eq [System.Drawing.Printing.PaperKind]::A4) { $a4 = $ps; break } }
if (-not $a4) {
  foreach ($ps in $doc.PrinterSettings.PaperSizes) {
    $w = [Math]::Min($ps.Width, $ps.Height); $h = [Math]::Max($ps.Width, $ps.Height)
    if ([Math]::Abs($w - 827) -le 12 -and [Math]::Abs($h - 1169) -le 12) { $a4 = $ps; break }
  }
}
if (-not $a4) { exit 23 }`;

export const PS_CHECK_A4 = `${PS_PRELUDE}${PS_FIND_A4}
$doc.Dispose()
[Console]::Out.Write('a4')`;

// Prints one landscape A4 page and writes "<printer>-<JobId>" for the spooler
// job it observed. Exit 21/22: nothing was submitted. Exit 24: no job observed.
export const PS_SPOOL_HALF_PAGE = `${PS_PRELUDE}${PS_FIND_A4}
$winPath = [string]$cfg.winPath
$docName = [string]$cfg.docName
$prefix = [string]$cfg.printer + ','
if (-not [System.IO.File]::Exists($winPath)) { exit 21 }
$img = $null
$started = $false
$state = @{ jobId = 0 }
$find = {
  $m = Get-CimInstance -ClassName Win32_PrintJob | Where-Object { $_.Name -and $_.Name.StartsWith($prefix, [System.StringComparison]::Ordinal) -and $_.Document -ceq $docName } | Sort-Object -Property JobId -Descending | Select-Object -First 1
  if ($m -and [int]$m.JobId -gt 0) { $state.jobId = [int]$m.JobId }
}
try {
  $img = [System.Drawing.Image]::FromFile($winPath)
  $doc.DocumentName = $docName
  $doc.PrintController = [System.Drawing.Printing.StandardPrintController]::new()
  $doc.OriginAtMargins = $false
  $doc.PrinterSettings.Copies = 1
  if ($doc.PrinterSettings.CanDuplex) { $doc.PrinterSettings.Duplex = [System.Drawing.Printing.Duplex]::Simplex }
  $doc.DefaultPageSettings.Landscape = $true
  $doc.DefaultPageSettings.PaperSize = $a4
  $doc.add_PrintPage({
    param($sender, $e)
    $rect = $e.Graphics.VisibleClipBounds
    if ($rect.Width -le 0 -or $rect.Height -le 0) { $rect = $e.PageBounds }
    $scale = [Math]::Min([double]$rect.Width / $img.Width, [double]$rect.Height / $img.Height)
    $w = [float]($img.Width * $scale); $h = [float]($img.Height * $scale)
    $e.Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $e.Graphics.DrawImage($img, [float]($rect.X + ($rect.Width - $w) / 2.0), [float]($rect.Y + ($rect.Height - $h) / 2.0), $w, $h)
    $e.HasMorePages = $false
    try { & $find } catch {}
  })
  $started = $true
  $doc.Print()
} catch {
  if (-not $started) { exit 22 }
  throw
} finally {
  if ($img) { $img.Dispose() }
  $doc.Dispose()
}
if ($state.jobId -le 0) { try { & $find } catch {} }
if ($state.jobId -le 0) { exit 24 }
[Console]::Out.Write([string]$cfg.printer + '-' + $state.jobId)`;

const WSL_POWERSHELL_FALLBACK = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

function spawnPsOnce(binary, encoded, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      finish(Object.assign(new Error('powershell_timeout'), {code: 'ETIMEDOUT', killed: true}));
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.stdin.on('error', () => {});
    child.on('error', err => finish(err));
    child.on('close', code => (code === 0 ? finish(null, {stdout, stderr}) : finish(Object.assign(new Error('powershell_failed'), {code, stdout, stderr}))));
    child.stdin.end(JSON.stringify(payload ?? {}), 'utf8');
  });
}

/** Runs a PowerShell script on the Windows host with a JSON payload on stdin (no string interpolation). */
export async function defaultPsRun(script, payload, {binary = 'powershell.exe', timeoutMs = 30000} = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    return await spawnPsOnce(binary, encoded, payload, timeoutMs);
  } catch (err) {
    if (err?.code === 'ENOENT' && binary === 'powershell.exe') {
      return spawnPsOnce(WSL_POWERSHELL_FALLBACK, encoded, payload, timeoutMs);
    }
    throw err;
  }
}

export async function detectDefaultPrinter({execImpl = execFileAsync, wsl = isWslEnvironment(), win32 = isNativeWindows(), psRun = defaultPsRun} = {}) {
  try {
    if (wsl || win32) return String((await psRun(PS_DEFAULT_PRINTER, {}, {timeoutMs: 10000})).stdout || '').trim() || null;
    const {stdout} = await execImpl('lpstat', ['-d'], {env: {...process.env, LC_ALL: 'C'}});
    const match = String(stdout || '').match(/[:：]\s*(\S+)\s*$/);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

/** CUPS job ids (`PRINTER-N`) currently known for a queue, including completed ones. */
export async function cupsJobs(printer, {execImpl = execFileAsync} = {}) {
  const {stdout} = await execImpl('lpstat', ['-W', 'all', '-o', printer], {env: {...process.env, LC_ALL: 'C'}, timeout: 10000});
  return String(stdout || '').split('\n').map(line => line.trim().split(/\s+/)[0]).filter(id => id.startsWith(`${printer}-`) && /-\d+$/.test(id));
}

// English "request id is PRINTER-N (1 file(s))"; zh_TW "要求ID為PRINTER-N（…）".
export function parseLpRequestId(stdout) {
  const text = String(stdout || '');
  const match = text.match(/request id is (\S+)/i) || text.match(/要求ID為(\S+?)(?:（|\(|\s|$)/);
  return match ? match[1].replace(/-$/, '') : null;
}

export async function wslToWinPath(file, {execImpl = execFileAsync} = {}) {
  let stdout;
  try {
    ({stdout} = await execImpl('wslpath', ['-w', file], {timeout: 5000}));
  } catch {
    throw codeError('printer_missing', {notSent: true});
  }
  const out = String(stdout || '').trim();
  if (!out || /[\r\n\0]/.test(out)) throw codeError('printer_missing', {notSent: true});
  return out;
}

/** WSL2: the target printer must list A4 before anything is sent. */
export async function assertWslA4(printer, {psRun = defaultPsRun} = {}) {
  try {
    await psRun(PS_CHECK_A4, {printer}, {timeoutMs: 15000});
  } catch (err) {
    if (err?.code === 23) throw codeError('a4_paper_unsupported', {notSent: true, retryable: true, printer});
    throw codeError('printer_missing', {notSent: true});
  }
}

/**
 * Single physical print entry point. Under the printer lock it checks the
 * journal, the sheet (assertHalfPageSheet), the printer and its paper, and only
 * then writes `printing` and submits. Refusals before submission are notSent
 * and leave the journal untouched; after submission any doubt is print_uncertain
 * or print_job_required, never a silent retry.
 */
export async function spoolHalfPageA4({
  dataDir,
  waybillNo,
  carrier = null,
  pngPath,
  expectedSha256 = null,
  printer = null,
  allowReprint = false,
  execImpl = execFileAsync,
  wsl = isWslEnvironment(),
  win32 = isNativeWindows(),
  psRun = defaultPsRun,
  toWinPath = file => (win32 ? Promise.resolve(file) : wslToWinPath(file, {execImpl})),
  verifySlip,
  verifyOptions = {},
}) {
  return withLocalLock(dataDir, 'printer', async () => {
    const journal = new PrintJournal(dataDir);
    await journal.assertCanPrint(waybillNo, {allowReprint});
    const sheet = await assertHalfPageSheet(pngPath, {id: waybillNo, carrier, expectedSha256, ...(verifySlip ? {verifySlip} : {}), execImpl, ...verifyOptions});

    const usePowershell = wsl || win32;
    const targetPrinter = printer || (await detectDefaultPrinter({execImpl, wsl, win32, psRun}));
    if (!targetPrinter) throw codeError('no_printer', {notSent: true});

    let winPath = null;
    let before = [];
    if (usePowershell) {
      winPath = win32 ? pngPath : await toWinPath(pngPath);
      await assertWslA4(targetPrinter, {psRun});
    } else {
      try {
        before = await cupsJobs(targetPrinter, {execImpl});
      } catch {
        throw codeError('printer_missing', {notSent: true});
      }
    }

    const backend = win32 ? 'win32_ps' : (wsl ? 'wsl_host' : 'cups');
    await journal.beginPrinting(waybillNo, {allowReprint, meta: {printer: targetPrinter, backend, sheetSha256: sheet.sheetSha256}});
    const uncertain = async (code, reason = code) => {
      await journal.markUncertain(waybillNo, reason);
      return codeError(code, {waybillNo});
    };
    const notSent = async (code, extra = {}) => {
      await journal.abandon(waybillNo);
      return codeError(code, {notSent: true, ...extra});
    };

    let printerJobId;
    if (usePowershell) {
      const docName = `couriermcp-half-page-${waybillNo}-${randomBytes(4).toString('hex')}`;
      let stdout;
      try {
        ({stdout} = await psRun(PS_SPOOL_HALF_PAGE, {printer: targetPrinter, winPath, docName}, {timeoutMs: 60000}));
      } catch (err) {
        if (err?.code === 23) throw await notSent('a4_paper_unsupported', {retryable: true});
        if (err?.code === 20 || err?.code === 21 || err?.code === 22 || err?.code === 'ENOENT') throw await notSent('printer_missing');
        if (err?.code === 24) throw await uncertain('print_job_required');
        throw await uncertain('print_uncertain', err?.code === 'ETIMEDOUT' ? 'spool_timeout' : 'spool_failed');
      }
      printerJobId = String(stdout || '').trim();
      if (!printerJobId.startsWith(`${targetPrinter}-`) || !/-[1-9]\d*$/.test(printerJobId)) throw await uncertain('print_job_required');
    } else {
      const args = ['-d', targetPrinter, '-o', 'media=A4', '-o', 'fit-to-page', '-o', 'sides=one-sided', '-n', '1', pngPath];
      let stdout;
      try {
        ({stdout} = await execImpl('lp', args, {env: {...process.env, LC_ALL: 'C'}, timeout: 20000}));
      } catch (err) {
        if (err?.code === 'ENOENT') throw await notSent('printer_missing');
        // The spooler may already hold the sheet; never assume it did not print.
        throw await uncertain('print_uncertain', 'spool_failed');
      }
      printerJobId = parseLpRequestId(stdout);
      if (!printerJobId || before.includes(printerJobId)) throw await uncertain('print_job_required');
      let after;
      try {
        after = await cupsJobs(targetPrinter, {execImpl});
      } catch {
        throw await uncertain('print_job_required');
      }
      if (!after.includes(printerJobId)) throw await uncertain('print_job_required');
    }

    const record = await journal.markPrinted(waybillNo, {printer: targetPrinter, backend, printerJobId, sheetSha256: sheet.sheetSha256});
    return {printed: true, ...record};
  }, {waitMs: 30000});
}
