import {randomBytes} from 'node:crypto';
import {chmod, mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname} from 'node:path';
import {defaultDataDir, runtimePaths} from './paths.mjs';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json');

export const DEFAULT_API_URL = 'https://api.couriermcp.com';
export const CLIENT_VERSION = pkg.version;
export const CLIENT_CAPABILITIES = [
  'sf.qr',
  'sf.door',
  'sf.pickup.v1',
  'jd.app.seal',
  'jd.web',
  'print.half_a4',
  'als.local',
];

export const VALID_APPROVAL_MODES = Object.freeze(['confirm_each', 'batch', 'auto']);
export const VALID_JD_BOOK_CHANNELS = Object.freeze(['auto', 'app', 'web']);
export const SF_PAY_WAY_TO_CODE = Object.freeze({sender: '1', receiver: '2', monthly: '4'});
export const SF_CODE_TO_PAY_WAY = Object.freeze({1: 'sender', 2: 'receiver', 4: 'monthly'});
const HK_PHONE_RE = /^\d{8}$/;

function configValidationError(message, key = null) {
  return Object.assign(new Error(message), {code: 'validation_error', ...(key ? {key} : {})});
}

export function createDefaultConfig() {
  return {
    schemaVersion: 1,
    apiUrl: DEFAULT_API_URL,
    apiKey: '',
    // approvalMode is strictly local-only and read-only from MCP/REST adapters.
    approvalMode: 'confirm_each',
    printPreviewDefault: true,
    autoLimits: {
      maxDailyParcels: 20,
      maxDailyHkd: 1500,
    },
    // Owner taps on a paired phone in confirm_each mode still get a (higher) daily cap.
    phoneApproveLimits: {
      maxDailyParcels: 100,
      maxDailyHkd: 10000,
    },
    // Daily cap for bookings made by remote AI connections (couriermcp agent).
    remoteLimits: {
      maxDailyParcels: 20,
      maxDailyHkd: 1500,
    },
    defaultCarrier: 'sf',
    shopName: '',
    webUrl: 'https://couriermcp.com',
    apiPort: 3781,
    deskPort: 3782,
    retentionDays: 30,
    localApiBearerToken: randomBytes(32).toString('hex'),
    deskSessionSecret: randomBytes(32).toString('hex'),
    shopSalt: randomBytes(16).toString('hex'),
    sender: {
      name: '',
      phone: '',
      address: '',
      district: '',
    },
    sf: {
      monthlyAccount: '',
      defaultPayWay: 'sender',
      payMethod: 'sender',
      paymentWayCode: '1',
    },
    jd: {
      monthlyAccount: '',
      defaultPayMethod: 'sender',
      bookChannel: 'auto',
    },
    printer: {
      name: '',
      paperMode: 'half_a4',
    },
  };
}

export async function atomicWriteJson(filePath, data, mode = 0o600) {
  await mkdir(dirname(filePath), {recursive: true, mode: 0o700});
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, {encoding: 'utf8', mode});
  await chmod(tmp, mode).catch(() => {});
  await rename(tmp, filePath);
}

function normalizeSfSection(rawSf, baseSf) {
  const merged = {...baseSf, ...(rawSf && typeof rawSf === 'object' ? rawSf : {})};
  const hasExplicitCode = rawSf && typeof rawSf === 'object' && Object.hasOwn(rawSf, 'paymentWayCode') && rawSf.paymentWayCode !== undefined;
  const hasExplicitPayWay = rawSf && typeof rawSf === 'object' && (Object.hasOwn(rawSf, 'defaultPayWay') || Object.hasOwn(rawSf, 'payMethod'));

  let payWay = merged.defaultPayWay || merged.payMethod || 'sender';
  if (hasExplicitCode && !hasExplicitPayWay) {
    const code = String(rawSf.paymentWayCode).trim();
    if (!Object.hasOwn(SF_CODE_TO_PAY_WAY, code)) {
      throw configValidationError(`invalid_sf_payment_way_code:${code}`, 'sf.paymentWayCode');
    }
    payWay = SF_CODE_TO_PAY_WAY[code];
  } else if (hasExplicitCode && hasExplicitPayWay) {
    const code = String(rawSf.paymentWayCode).trim();
    if (!Object.hasOwn(SF_CODE_TO_PAY_WAY, code)) {
      throw configValidationError(`invalid_sf_payment_way_code:${code}`, 'sf.paymentWayCode');
    }
    // Keep explicit defaultPayWay / payMethod if consistent, else code wins if it was explicitly changed
    const explicitWay = rawSf.payMethod ?? rawSf.defaultPayWay;
    if (explicitWay && Object.hasOwn(SF_PAY_WAY_TO_CODE, explicitWay)) {
      payWay = explicitWay;
    } else {
      payWay = SF_CODE_TO_PAY_WAY[code];
    }
  } else if (rawSf && typeof rawSf === 'object' && Object.hasOwn(rawSf, 'payMethod') && !Object.hasOwn(rawSf, 'defaultPayWay')) {
    payWay = rawSf.payMethod;
  }

  if (payWay && Object.hasOwn(SF_PAY_WAY_TO_CODE, payWay)) {
    merged.defaultPayWay = payWay;
    merged.payMethod = payWay;
    merged.paymentWayCode = SF_PAY_WAY_TO_CODE[payWay];
  } else {
    merged.defaultPayWay = String(payWay || 'sender');
    merged.payMethod = merged.defaultPayWay;
    merged.paymentWayCode = SF_PAY_WAY_TO_CODE[merged.defaultPayWay] || '1';
  }
  return merged;
}

function normalizeJdSection(rawJd, baseJd) {
  const merged = {...baseJd, ...(rawJd && typeof rawJd === 'object' ? rawJd : {})};
  const rawBookChannel = merged.bookChannel === undefined || merged.bookChannel === '' ? 'auto' : String(merged.bookChannel).trim();
  if (!VALID_JD_BOOK_CHANNELS.includes(rawBookChannel)) {
    throw configValidationError(`invalid_jd_book_channel:${rawBookChannel}`, 'jd.bookChannel');
  }
  merged.bookChannel = rawBookChannel;
  if (rawJd && typeof rawJd === 'object' && Object.hasOwn(rawJd, 'payMethod') && !Object.hasOwn(rawJd, 'defaultPayMethod')) {
    merged.defaultPayMethod = String(rawJd.payMethod || 'sender');
  }
  return merged;
}

export function validateConfig(raw) {
  const base = createDefaultConfig();
  const senderSource = raw?.sender === null ? {} : (raw?.sender || {});
  const merged = {
    ...base,
    ...(raw && typeof raw === 'object' ? raw : {}),
    printPreviewDefault: raw?.printPreviewDefault === undefined ? base.printPreviewDefault : Boolean(raw.printPreviewDefault),
    autoLimits: {...base.autoLimits, ...(raw?.autoLimits || {})},
    phoneApproveLimits: {...base.phoneApproveLimits, ...(raw?.phoneApproveLimits || {})},
    remoteLimits: {...base.remoteLimits, ...(raw?.remoteLimits || {})},
    sender: {...base.sender, ...senderSource},
    sf: normalizeSfSection(raw?.sf, base.sf),
    jd: normalizeJdSection(raw?.jd, base.jd),
    printer: {...base.printer, ...(raw?.printer || {})},
  };
  if (!VALID_APPROVAL_MODES.includes(merged.approvalMode)) {
    throw new Error(`invalid_approval_mode:${merged.approvalMode}`);
  }
  if (!Number.isFinite(merged.autoLimits.maxDailyParcels) || merged.autoLimits.maxDailyParcels < 0) {
    throw new Error('invalid_auto_limits_parcels');
  }
  if (!Number.isFinite(merged.autoLimits.maxDailyHkd) || merged.autoLimits.maxDailyHkd < 0) {
    throw new Error('invalid_auto_limits_hkd');
  }
  for (const field of ['maxDailyParcels', 'maxDailyHkd']) {
    if (!Number.isFinite(merged.remoteLimits[field]) || merged.remoteLimits[field] < 0) throw new Error(`invalid_remote_limits_${field}`);
  }
  if (merged.defaultCarrier !== 'sf' && merged.defaultCarrier !== 'jd') {
    throw new Error(`invalid_default_carrier:${merged.defaultCarrier}`);
  }
  const retention = raw?.retentionDays === undefined ? base.retentionDays : Number(raw.retentionDays);
  if (!Number.isInteger(retention) || retention < 1 || retention > 365) {
    throw configValidationError('retentionDays must be an integer between 1 and 365.', 'retentionDays');
  }
  merged.retentionDays = retention;
  const phone = String(merged.sender.phone || '').trim();
  if (phone && !HK_PHONE_RE.test(phone)) {
    throw configValidationError('sender.phone must be an 8-digit Hong Kong phone number.', 'sender.phone');
  }
  merged.sender.phone = phone;
  return merged;
}

export async function loadConfig(dataDir = defaultDataDir()) {
  const {configFile} = runtimePaths(dataDir);
  try {
    const text = await readFile(configFile, 'utf8');
    return validateConfig(JSON.parse(text));
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return createDefaultConfig();
    }
    throw err;
  }
}

export async function initConfig(dataDir = defaultDataDir(), overrides = {}) {
  const {root, configFile} = runtimePaths(dataDir);
  await mkdir(root, {recursive: true, mode: 0o700});
  let existing = null;
  try {
    existing = JSON.parse(await readFile(configFile, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const config = validateConfig({...(existing || createDefaultConfig()), ...overrides});
  await atomicWriteJson(configFile, config, 0o600);
  return {config, configFile};
}

export async function saveConfig(config, dataDir = defaultDataDir()) {
  const {configFile} = runtimePaths(dataDir);
  const validated = validateConfig(config);
  await atomicWriteJson(configFile, validated, 0o600);
  return validated;
}

const maskTail = value => {
  const text = String(value || '');
  if (!text) return '';
  return text.length <= 4 ? '*'.repeat(text.length) : `${'*'.repeat(Math.min(6, text.length - 4))}${text.slice(-4)}`;
};

/** couriermcp://config & doctor: account numbers and phone numbers are masked. */
export function maskedConfigView(config) {
  const view = publicConfigView(config);
  return {
    ...view,
    sender: {...view.sender, phone: maskTail(view.sender?.phone)},
    sf: {...view.sf, monthlyAccount: maskTail(view.sf?.monthlyAccount)},
    jd: {...view.jd, monthlyAccount: maskTail(view.jd?.monthlyAccount)},
  };
}

// What couriermcp_config_set may change. approvalMode, limits, keys and URLs are owner-only.
const CONFIG_SET_ALLOWED = Object.freeze({
  shopName: 'string',
  defaultCarrier: 'string',
  printPreviewDefault: 'boolean',
  sender: ['name', 'phone', 'address', 'district'],
  sf: ['monthlyAccount', 'defaultPayWay', 'payMethod', 'paymentWayCode'],
  jd: ['monthlyAccount', 'defaultPayMethod', 'payMethod', 'bookChannel'],
  printer: ['name'],
});

export function applyConfigSet(config, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw configValidationError('validation_error');
  if (Object.hasOwn(patch, 'approvalMode')) {
    throw Object.assign(new Error('approvalMode can only be changed by the shop owner in ~/.couriermcp/config.json.'), {code: 'approval_mode_read_only'});
  }
  const next = structuredClone(config);
  for (const [key, value] of Object.entries(patch)) {
    const rule = CONFIG_SET_ALLOWED[key];
    if (!rule) throw Object.assign(new Error(`${key} is not settable from MCP.`), {code: 'config_key_read_only', key});
    if (rule === 'string') {
      if (typeof value !== 'string' || value.length > 120) throw configValidationError(`${key} must be a short string.`, key);
      next[key] = value;
      continue;
    }
    if (rule === 'boolean') {
      if (typeof value !== 'boolean') throw configValidationError(`${key} must be a boolean.`, key);
      next[key] = value;
      continue;
    }
    if (key === 'sender' && value === null) {
      next.sender = {name: '', phone: '', address: '', district: ''};
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw configValidationError(`${key} must be an object.`, key);
    for (const [sub, subValue] of Object.entries(value)) {
      if (!rule.includes(sub)) throw Object.assign(new Error(`${key}.${sub} is not settable from MCP.`), {code: 'config_key_read_only', key: `${key}.${sub}`});
      if (typeof subValue !== 'string' || subValue.length > 300) throw configValidationError(`${key}.${sub} must be a string.`, `${key}.${sub}`);
      if (key === 'sf' && sub === 'paymentWayCode') {
        const code = subValue.trim();
        if (!Object.hasOwn(SF_CODE_TO_PAY_WAY, code)) throw configValidationError(`sf.paymentWayCode must be one of 1, 2, 4.`, 'sf.paymentWayCode');
        const mapped = SF_CODE_TO_PAY_WAY[code];
        next.sf = {...next.sf, paymentWayCode: code, defaultPayWay: mapped, payMethod: mapped};
        continue;
      }
      if (key === 'sf' && (sub === 'defaultPayWay' || sub === 'payMethod')) {
        const way = subValue.trim();
        if (!Object.hasOwn(SF_PAY_WAY_TO_CODE, way)) throw configValidationError(`sf.${sub} must be one of sender, receiver, monthly.`, `sf.${sub}`);
        next.sf = {...next.sf, defaultPayWay: way, payMethod: way, paymentWayCode: SF_PAY_WAY_TO_CODE[way]};
        continue;
      }
      if (key === 'jd' && (sub === 'defaultPayMethod' || sub === 'payMethod')) {
        next.jd = {...next.jd, defaultPayMethod: subValue.trim()};
        continue;
      }
      if (key === 'jd' && sub === 'bookChannel') {
        const ch = subValue.trim() || 'auto';
        if (!VALID_JD_BOOK_CHANNELS.includes(ch)) throw configValidationError(`jd.bookChannel must be one of auto, app, web.`, 'jd.bookChannel');
        next.jd = {...next.jd, bookChannel: ch};
        continue;
      }
      if (key === 'sender' && sub === 'phone') {
        const phone = subValue.trim();
        if (phone && !HK_PHONE_RE.test(phone)) throw configValidationError('sender.phone must be an 8-digit Hong Kong phone number.', 'sender.phone');
        next.sender = {...next.sender, phone};
        continue;
      }
      next[key] = {...next[key], [sub]: subValue};
    }
  }
  return validateConfig(next);
}

export function publicConfigView(config) {
  return {
    schemaVersion: config.schemaVersion,
    apiUrl: config.apiUrl,
    hasApiKey: Boolean(config.apiKey),
    approvalMode: config.approvalMode,
    printPreviewDefault: config.printPreviewDefault ?? true,
    autoLimits: config.autoLimits,
    phoneApproveLimits: config.phoneApproveLimits,
    remoteLimits: config.remoteLimits,
    defaultCarrier: config.defaultCarrier,
    shopName: config.shopName,
    webUrl: config.webUrl,
    apiPort: config.apiPort,
    deskPort: config.deskPort,
    retentionDays: config.retentionDays ?? 30,
    sender: config.sender,
    sf: config.sf,
    jd: config.jd,
    printer: config.printer,
  };
}
