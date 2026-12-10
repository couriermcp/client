import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {runtimePaths} from '../core/paths.mjs';
import {codeError, loadSignedWebConfig, pageCall, readAcrossRedirect, withChromeSession} from '../browser/cdp.mjs';

/**
 * JD merchant-portal label capture (operator printing path). The portal's own
 * page code makes every request, so the page adds its own gateway headers; this
 * module never reads cookies or builds headers. Which module-cache global,
 * which page-API methods, which arguments: all come from the signed web config.
 */

export const LABEL_SOURCE = Object.freeze({fresh: 'portal', reused: 'reused'});
const PDF_MAGIC = Buffer.from('%PDF-');
const PDF_EOF = Buffer.from('%%EOF');
const MAX_BATCH = 20;

export function labelQueryWindow(now = Date.now(), {queryWindowDays = 30, tzOffsetHours = 8} = {}) {
  const day = 86400000;
  const local = time => new Date(time + tzOffsetHours * 3600000).toISOString().slice(0, 10);
  return {beginTime: `${local(now - queryWindowDays * day)} 00:00:00`, endTime: `${local(now)} 23:59:59`};
}

export function assertJdWaybill(code, config) {
  const pattern = new RegExp(config?.waybillPattern || '^JD[A-Z0-9]+$');
  if (typeof code !== 'string' || code.length > 40 || !pattern.test(code)) throw codeError('invalid_tracking_code');
  return code;
}

export function jdLabelPdfPath(dataDir, waybillNo) {
  if (!/^JD[A-Z0-9]+$/.test(String(waybillNo || ''))) throw codeError('invalid_tracking_code');
  return join(runtimePaths(dataDir).labelCacheJdDir, `${waybillNo}-label.pdf`);
}

export const isPdf = bytes => {
  if (!Buffer.isBuffer(bytes) || bytes.length < PDF_MAGIC.length + PDF_EOF.length) return false;
  if (!bytes.subarray(0, 5).equals(PDF_MAGIC)) return false;
  const tailStart = Math.max(0, bytes.length - 1024);
  return bytes.subarray(tailStart).includes(PDF_EOF);
};

async function writePdfAtomic(file, bytes) {
  const dir = join(file, '..');
  await mkdir(dir, {recursive: true, mode: 0o700});
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  await writeFile(tmp, bytes, {mode: 0o600});
  await rename(tmp, file);
}

export async function readCachedLabel(file) {
  try {
    const bytes = await readFile(file);
    return isPdf(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Runs inside the signed-in portal frame page. Self-contained: it receives the
 * portal section of the verified config and the runtime values, and returns a
 * plain state object. `mode` is 'label' (fetch the PDF) or 'lookup' (find the row).
 */
export async function portalLabelScript(cfg, vars) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const get = (obj, path) => String(path || '').split('.').filter(Boolean).reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
  const fill = template => {
    if (Array.isArray(template)) return template.map(fill);
    if (template && typeof template === 'object') {
      const keys = Object.keys(template);
      if (keys.length === 1 && typeof template.$var === 'string') return Object.prototype.hasOwnProperty.call(vars, template.$var) ? vars[template.$var] : null;
      const out = {};
      for (const key of keys) out[key] = fill(template[key]);
      return out;
    }
    return template;
  };
  const stop = cfg.stopCodes;
  const surface = () => {
    const text = String((document.body && document.body.innerText) || '');
    if (new RegExp(cfg.surface.loginPathPattern, 'i').test(location.pathname) || new RegExp(cfg.surface.loginQueryPattern, 'i').test(location.search)) return 'signed_out';
    if (cfg.surface.loginMarkers.some(marker => text.includes(marker))) return 'signed_out';
    if (cfg.surface.signedInMarkers.some(marker => text.includes(marker))) return 'signed_in';
    return 'loading';
  };
  const wanted = Object.values(cfg.methods);
  const findApis = () => {
    const pattern = new RegExp(cfg.moduleCache.globalPattern);
    const name = Object.keys(window).find(key => pattern.test(key) && Array.isArray(window[key]));
    if (!name) return null;
    let req = null;
    const id = cfg.moduleCache.probePrefix + Date.now();
    window[name].push([[id], {[id]: (module, exports, require) => { req = require; }}, [[id]]]);
    const found = {};
    for (const mod of Object.values((req && req.c) || {})) {
      const exported = mod && mod.exports;
      for (const key of cfg.moduleCache.exportKeys) {
        const candidate = key ? exported && exported[key] : exported;
        if (!candidate || typeof candidate !== 'object') continue;
        for (const method of wanted) if (!found[method] && typeof candidate[method] === 'function') found[method] = candidate;
      }
    }
    return wanted.every(method => found[method]) ? found : null;
  };

  let apis = null;
  for (let attempt = 0; attempt < cfg.poll.attempts; attempt += 1) {
    const seen = surface();
    if (seen === 'signed_out') return {state: stop.signedOut};
    if (seen === 'signed_in') apis = findApis();
    if (apis) break;
    await sleep(cfg.poll.intervalMs);
  }
  if (!apis) return {state: surface() === 'signed_out' ? stop.signedOut : stop.pageChanged, step: 'apis'};
  const call = async (method, args) => {
    try {
      const response = await apis[method][method](args);
      return response && response.data !== undefined ? response.data : null;
    } catch {
      return null;
    }
  };

  const config = await call(cfg.methods.config, fill(cfg.configArgs));
  if (!config || config.code !== cfg.successCode) return {state: stop.unavailable, step: 'config'};
  const settings = get(config, cfg.configPaths.settings);
  const printPreview = Number(settings && settings[cfg.configPaths.printPreview]);
  if (!settings || !Number.isFinite(printPreview)) return {state: stop.pageChanged, step: 'config'};
  if (!cfg.printPreviewAllowed.includes(printPreview)) return {state: stop.modeUnsupported, printPreview, detail: cfg.printPreviewModes[String(printPreview)] || 'unknown'};

  const list = await call(cfg.methods.list, fill(cfg.listArgs));
  if (!list || list.code !== cfg.successCode) return {state: stop.unavailable, step: 'list'};
  const allRows = get(list, cfg.listRowsPath);
  if (!Array.isArray(allRows)) return {state: stop.pageChanged, step: 'list'};
  const rows = allRows.filter(row => row && row[cfg.rowWaybillKey] === vars.code);
  if (!rows.length) return {state: stop.notFound};
  if (rows.length !== 1) return {state: stop.notUnique, hits: rows.length};
  const orderId = rows[0][cfg.rowOrderKey] ?? null;
  if (vars.mode === 'lookup') return {state: 'found', orderId: orderId == null ? null : String(orderId)};

  vars = {...vars, orderId, printPreview, printSize: settings[cfg.configPaths.printSize]};
  const printed = await call(cfg.methods.print, fill(cfg.printArgs));
  if (!printed || printed.code !== cfg.successCode || !printed.data) return {state: stop.unavailable, step: 'print'};
  const result = printed.data;
  const failed = cfg.printResult.failedKeys.some(key => (Array.isArray(result[key]) ? result[key].length > 0 : Boolean(result[key])));
  if (failed) return {state: stop.unavailable, step: 'print'};
  const link = String(result[cfg.printResult.pdfUrlKey] || '');
  if (!link) return {state: stop.unavailable, step: cfg.printResult.asyncKeys.some(key => result[key]) ? 'async' : 'print'};
  // Fetched by its path on the page's own origin, never on another host.
  const path = new RegExp(cfg.pdfUrlPattern, 'i').test(link) && (link.match(/[^/](\/[^/].*)/) || [])[1];
  if (!path) return {state: stop.unavailable, step: 'pdf_url'};
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin) return {state: stop.unavailable, step: 'pdf_url'};
  let bytes;
  try {
    const response = await fetch(url.href, {method: 'GET', credentials: 'include'});
    if (!response.ok) return {state: stop.unavailable, step: 'pdf', status: response.status};
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return {state: stop.unavailable, step: 'pdf'};
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  if (!binary.startsWith('%PDF-') || !binary.slice(Math.max(0, binary.length - 1024)).includes('%%EOF')) return {state: stop.unavailable, step: 'pdf'};
  return {state: 'ready', b64: btoa(binary), bytes: bytes.length};
}

/** Runs inside the portal frame page: signed_in | signed_out | loading, after polling. */
export async function portalSurfaceScript(cfg) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const seen = () => {
    const text = String((document.body && document.body.innerText) || '');
    const host = String(location.hostname || '').toLowerCase();
    const onJdlHttps = location.protocol === 'https:' && (host === 'jdl.com' || host.endsWith('.jdl.com'));
    if (!onJdlHttps) return 'signed_out';
    if (new RegExp(cfg.surface.loginPathPattern, 'i').test(location.pathname) || new RegExp(cfg.surface.loginQueryPattern, 'i').test(location.search)) return 'signed_out';
    if (cfg.surface.loginMarkers.some(marker => text.includes(marker))) return 'signed_out';
    if (cfg.surface.signedInMarkers.some(marker => text.includes(marker))) return 'signed_in';
    return 'loading';
  };
  let state = seen();
  for (let attempt = 0; state === 'loading' && attempt < cfg.poll.attempts; attempt += 1) {
    await sleep(cfg.poll.intervalMs);
    state = seen();
  }
  return state;
}

export function portalVars(config, code, {now = Date.now(), mode = 'label'} = {}) {
  return {code, mode, ...labelQueryWindow(now, config.portal)};
}

async function labelOnPage(page, config, code, now) {
  const label = await page.evaluate(pageCall(portalLabelScript, config.portal, portalVars(config, code, {now})));
  const stop = config.portal.stopCodes;
  if (label?.state === stop.signedOut) return {signedOut: true};
  if (label?.state !== 'ready' || typeof label.b64 !== 'string') {
    return {error: label?.state || stop.unavailable, ...(label?.step ? {step: label.step} : {}), ...(label?.detail ? {detail: label.detail} : {})};
  }
  const pdf = Buffer.from(label.b64, 'base64');
  if (!isPdf(pdf)) return {error: stop.unavailable, step: 'pdf'};
  return {pdf};
}

export class JdPortal {
  constructor({dataDir, engine = null, loadConfig = null, session = withChromeSession, now = () => Date.now()} = {}) {
    this.dataDir = dataDir;
    this.engine = engine;
    this.loadConfig = loadConfig || (() => loadSignedWebConfig(engine));
    this.session = session;
    this.now = now;
    this._config = null;
  }

  async config() {
    if (!this._config) this._config = await this.loadConfig();
    return this._config;
  }

  sessionOptions(config) {
    return {
      dataDir: this.dataDir,
      profileDir: runtimePaths(this.dataDir).chromePortalProfile,
      profileName: config.portal.profile,
      allowedOrigins: config.allowedOrigins,
    };
  }

  /**
   * The canonical label PDF for one waybill at label-cache/jd/<W>-label.pdf.
   * freshLabel:false reuses a valid cached PDF without opening the portal
   * (JD logs every portal label fetch as a print).
   */
  async fetchLabel({waybillNo, freshLabel = true, channel = 'jd.portal'} = {}) {
    if (channel && channel !== 'jd.portal') throw codeError('portal_print_required', {channel});
    const file = jdLabelPdfPath(this.dataDir, waybillNo);
    if (freshLabel === false) {
      const cached = await readCachedLabel(file);
      if (cached) return {state: 'label_ready', waybillNo, file, bytes: cached.length, labelSource: LABEL_SOURCE.reused};
    }
    const config = await this.config();
    assertJdWaybill(waybillNo, config);
    const now = this.now();
    return this.session(this.sessionOptions(config), async page => {
      await page.navigate(config.portal.frameUrl);
      const label = await labelOnPage(page, config, waybillNo, now);
      if (label.signedOut) {
        await this.engine?.sessions?.markBrowserChannel?.('jd.portal', 'signed_out').catch(() => {});
        throw codeError(config.portal.stopCodes.signedOut, {waybillNo});
      }
      if (label.error) throw codeError(label.error, {waybillNo, ...(label.step ? {step: label.step} : {}), ...(label.detail ? {detail: label.detail} : {})});
      await writePdfAtomic(file, label.pdf);
      return {state: 'label_ready', waybillNo, file, bytes: label.pdf.length, labelSource: LABEL_SOURCE.fresh};
    });
  }

  /**
   * Several labels in one browser session and one page. A failed waybill does
   * not stop the others; a signed-out portal stops them all, and nothing after
   * it is requested.
   */
  async fetchLabels({waybillNos, freshLabel = true} = {}) {
    if (!Array.isArray(waybillNos) || !waybillNos.length || waybillNos.length > MAX_BATCH) throw codeError('validation_error', {reason: 'waybills'});
    if (new Set(waybillNos).size !== waybillNos.length) throw codeError('result_not_unique');
    const results = [];
    const pending = [];
    for (const waybillNo of waybillNos) {
      const file = jdLabelPdfPath(this.dataDir, waybillNo);
      const cached = freshLabel === false ? await readCachedLabel(file) : null;
      if (cached) results.push({waybillNo, state: 'label_ready', file, bytes: cached.length, labelSource: LABEL_SOURCE.reused});
      else pending.push({waybillNo, file});
    }
    if (!pending.length) return {state: 'labels_done', ready: results.length, labels: results};
    const config = await this.config();
    for (const {waybillNo} of pending) assertJdWaybill(waybillNo, config);
    const now = this.now();
    return this.session(this.sessionOptions(config), async page => {
      await page.navigate(config.portal.frameUrl);
      for (const {waybillNo, file} of pending) {
        const label = await labelOnPage(page, config, waybillNo, now);
        if (label.signedOut) {
          await this.engine?.sessions?.markBrowserChannel?.('jd.portal', 'signed_out').catch(() => {});
          return {state: config.portal.stopCodes.signedOut, ready: results.filter(row => row.state === 'label_ready').length, labels: results, stoppedAt: waybillNo};
        }
        if (label.error) {
          results.push({waybillNo, state: label.error, ...(label.step ? {step: label.step} : {}), ...(label.detail ? {detail: label.detail} : {})});
          continue;
        }
        await writePdfAtomic(file, label.pdf);
        results.push({waybillNo, state: 'label_ready', file, bytes: label.pdf.length, labelSource: LABEL_SOURCE.fresh});
      }
      return {state: 'labels_done', ready: results.filter(row => row.state === 'label_ready').length, labels: results};
    });
  }

  /** Headless check that the saved portal profile is still signed in. */
  async checkSession() {
    const config = await this.config();
    return this.session(this.sessionOptions(config), async page => {
      await page.navigate(config.portal.frameUrl);
      const seen = await readAcrossRedirect(page, pageCall(portalSurfaceScript, config.portal));
      const state = seen === 'signed_in' ? 'signed_in' : seen === 'signed_out' ? 'signed_out' : 'unknown';
      if (state === 'signed_out') {
        await this.engine?.sessions?.markBrowserChannel?.('jd.portal', 'signed_out').catch(() => {});
      }
      return {state, channel: 'jd.portal'};
    });
  }

  /** Portal row lookup used as the last track-first channel. */
  async lookup(waybillNo) {
    const config = await this.config();
    assertJdWaybill(waybillNo, config);
    const now = this.now();
    return this.session(this.sessionOptions(config), async page => {
      await page.navigate(config.portal.frameUrl);
      const found = await page.evaluate(pageCall(portalLabelScript, config.portal, portalVars(config, waybillNo, {now, mode: 'lookup'})));
      if (found?.state === config.portal.stopCodes.signedOut) {
        await this.engine?.sessions?.markBrowserChannel?.('jd.portal', 'signed_out').catch(() => {});
      }
      if (found?.state === 'found') return {state: 'found', channel: 'jd.portal', waybillNo, orderId: found.orderId};
      return {state: found?.state || config.portal.stopCodes.unavailable, channel: 'jd.portal', waybillNo};
    });
  }
}
