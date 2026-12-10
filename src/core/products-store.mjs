import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {atomicWriteJson} from './config-store.mjs';
import {withLocalLockRetry} from './locks.mjs';
import {runtimePaths} from './paths.mjs';

export const MAX_PRODUCTS = 100;
export const MAX_PRODUCT_NAME = 60;
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

function fail(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function emptyCatalog() {
  return {schemaVersion: 1, rev: 0, updatedAt: null, items: []};
}

export const newProductId = () => `p_${randomBytes(6).toString('base64url')}`;

function toWeightGrams(item) {
  if (item.weightGrams != null) return item.weightGrams;
  if (item.defaultWeightKg != null) return Math.round(Number(item.defaultWeightKg) * 1000);
  return null;
}

/**
 * Validates one product. Weights are stored as integer grams so phone, browser
 * and PC produce identical canonical JSON; `defaultWeightKg` is accepted as input.
 */
export function normalizeProduct(raw, index = 0) {
  const field = `items[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('validation_error', `${field} must be an object.`);
  const name = typeof raw.name === 'string' ? raw.name.normalize('NFC').trim() : '';
  if (!name || name.length > MAX_PRODUCT_NAME) throw fail('validation_error', `${field}.name must be 1-${MAX_PRODUCT_NAME} characters.`);
  const id = raw.id == null || raw.id === '' ? newProductId() : String(raw.id);
  if (!ID_RE.test(id)) throw fail('validation_error', `${field}.id must be 1-32 letters, digits, "_" or "-".`);
  const weightGrams = toWeightGrams(raw);
  if (weightGrams != null && (!Number.isInteger(weightGrams) || weightGrams < 1 || weightGrams > 70000)) {
    throw fail('validation_error', `${field}.weightGrams must be an integer from 1 to 70000.`);
  }
  const priceHkd = raw.priceHkd == null || raw.priceHkd === '' ? null : Number(raw.priceHkd);
  if (priceHkd != null && (!Number.isFinite(priceHkd) || priceHkd < 0 || priceHkd > 1000000)) {
    throw fail('validation_error', `${field}.priceHkd must be a non-negative number.`);
  }
  const sku = raw.sku == null || raw.sku === '' ? null : String(raw.sku).trim().slice(0, 40);
  return {id, name, weightGrams, priceHkd, sku, active: raw.active !== false};
}

export function normalizeProducts(items) {
  if (!Array.isArray(items)) throw fail('validation_error', 'items must be an array.');
  if (items.length > MAX_PRODUCTS) throw fail('validation_error', `At most ${MAX_PRODUCTS} products are allowed.`);
  const out = items.map(normalizeProduct);
  const seen = new Set();
  for (const item of out) {
    if (seen.has(item.id)) throw fail('validation_error', `Duplicate product id ${item.id}.`);
    seen.add(item.id);
  }
  return out;
}

const view = catalog => ({
  ...catalog,
  items: catalog.items.map(item => ({...item, defaultWeightKg: item.weightGrams == null ? null : item.weightGrams / 1000})),
});

/**
 * Single source of truth for the shop's product buttons: ~/.couriermcp/products.json (0600).
 * Writes are optimistic: callers pass the `baseRev` they read, and a stale save
 * fails with `catalog_conflict` carrying the current catalog.
 */
export class ProductsStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = runtimePaths(dataDir).productsFile;
  }

  async read() {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8'));
      return {
        schemaVersion: 1,
        rev: Number.isInteger(raw.rev) ? raw.rev : 0,
        updatedAt: raw.updatedAt || null,
        items: normalizeProducts(Array.isArray(raw.items) ? raw.items : []),
      };
    } catch (err) {
      if (err?.code === 'ENOENT') return emptyCatalog();
      throw err;
    }
  }

  async list() {
    return view(await this.read());
  }

  async save({baseRev, items}) {
    if (!Number.isInteger(baseRev) || baseRev < 0) throw fail('validation_error', 'baseRev must be the integer rev you last read.');
    const normalized = normalizeProducts(items);
    return withLocalLockRetry(this.dataDir, 'catalog', async () => {
      const current = await this.read();
      if (current.rev !== baseRev) {
        throw fail('catalog_conflict', `Catalog changed since rev ${baseRev}; current rev is ${current.rev}.`, {current: view(current)});
      }
      const next = {schemaVersion: 1, rev: current.rev + 1, updatedAt: new Date().toISOString(), items: normalized};
      await writeWithRetry(this.file, next);
      return view(next);
    });
  }

  async add(item) {
    const current = await this.read();
    return this.save({baseRev: current.rev, items: [...current.items, item]});
  }

  async remove(id) {
    const current = await this.read();
    const items = current.items.filter(item => item.id !== id);
    if (items.length === current.items.length) throw fail('not_found', `No product with id ${id}.`);
    return this.save({baseRev: current.rev, items});
  }
}

// Windows can briefly lock the target during rename (antivirus, indexers).
async function writeWithRetry(file, data, attempts = 5) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await atomicWriteJson(file, data, 0o600);
    } catch (err) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || attempt >= attempts) throw err;
      await new Promise(resolve => setTimeout(resolve, 50 * attempt));
    }
  }
}
