import {readFile, stat} from 'node:fs/promises';
import {scopeOf, sha256Hex, visibleItems} from './batch-store.mjs';
import {atomicWriteJson} from './config-store.mjs';
import {computeLinkId, fromB64u, importHmacKey, randomId22, signLinkMac} from './e2ee.mjs';
import {quoteAmountHkd} from './engine.mjs';
import {withLocalLockRetry} from './locks.mjs';
import {runtimePaths} from './paths.mjs';
import {carrierStatusView, validateCustomerPayload} from './watch.mjs';
import {PrintJournal, WAYBILL_RE, assertTruncationAcknowledged, verifyPrintPreviewId} from '../print/paper-guard.mjs';

export const MCP_CAP = 'mcp.v1';
export const SF_PICKUP_CAP = 'sf.pickup.v1';

/**
 * The only tools a remote AI connection may run, with the scope each needs.
 * The Worker checks scopes too; this PC is the final authority.
 */
export const REMOTE_TOOLS = Object.freeze({
  couriermcp_status: 'mcp:read',
  couriermcp_resolve_hk_district: 'mcp:read',
  couriermcp_sf_search_points: 'mcp:read',
  couriermcp_products_list: 'mcp:read',
  couriermcp_orders_recent: 'mcp:read',
  couriermcp_shipment_track: 'mcp:read',
  couriermcp_shipment_list: 'mcp:read',
  couriermcp_auth_status: 'mcp:read',
  couriermcp_label_preview: 'mcp:read',
  couriermcp_batch_review: 'mcp:read',
  couriermcp_shipment_draft: 'mcp:draft',
  couriermcp_cancel_preview: 'mcp:draft',
  couriermcp_products_save: 'mcp:draft',
  couriermcp_batch_add: 'mcp:draft',
  couriermcp_batch_remove: 'mcp:draft',
  couriermcp_shipment_commit: 'mcp:commit',
  couriermcp_cancel_commit: 'mcp:commit',
  couriermcp_approve_order: 'mcp:commit',
  couriermcp_cancel_order: 'mcp:commit',
  couriermcp_batch_commit: 'mcp:commit',
  couriermcp_shipment_print: 'mcp:print',
  couriermcp_reprint_order: 'mcp:print',
  couriermcp_label_print: 'mcp:print',
  couriermcp_create_order_link: 'mcp:links',
});

/** Setup, config and login tools never run over a remote connection. */
export const LOCAL_ONLY_TOOLS = Object.freeze([
  'couriermcp_doctor', 'couriermcp_setup_ensure_deps', 'couriermcp_config_set', 'couriermcp_auth_login',
  'couriermcp_auth_renew', 'couriermcp_action_poll', 'couriermcp_action_cancel',
]);

// The Worker drops replies over 256 KiB of JSON; base64 adds a third, so the PNG must stay well below that.
export const REMOTE_PREVIEW_IMAGE_MAX = 180 * 1024;

export function requiredRemoteScopes(name, args = {}) {
  const scope = REMOTE_TOOLS[name];
  if (!scope) return null;
  return name === 'couriermcp_shipment_commit' && args?.print === true ? [scope, 'mcp:print'] : [scope];
}

const DRAFT_ID_RE = /^draft_[0-9a-f]{24}$/;
const CANCEL_ID_RE = /^cancel_[0-9a-f]{24}$/;
const LINK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const AGENT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const STATE_TTL_MS = 7 * 86400000;
const DRAFT_KEYS = ['carrier', 'payMethod', 'paymentWayCode', 'reference', 'service', 'weightKg', 'volumeM3', 'volumeCm3', 'quantity', 'bookChannel', 'pickupStart', 'cargoName', 'remark', 'pickupRemark', 'expressFallbackApproved'];
const RECIPIENT_KEYS = ['name', 'phone', 'mobile', 'address', 'district', 'pickupPointCode'];

/** 陳大文 -> 陳**, Chan Tai Man -> C*** (never the full name). */
export function maskName(name) {
  const chars = [...String(name || '').trim()];
  if (!chars.length) return null;
  return `${chars[0]}${'*'.repeat(Math.min(3, Math.max(1, chars.length - 1)))}`;
}

export function toolResult(payload) {
  return {content: [{type: 'text', text: JSON.stringify(payload)}], structuredContent: payload, isError: false};
}

export function toolError(code, message, extra = {}) {
  const structuredContent = {code, message, ...extra};
  return {isError: true, content: [{type: 'text', text: JSON.stringify(structuredContent)}], structuredContent};
}

function codeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

// Error messages from the file system can carry local paths; only coded,
// lower_snake errors are passed through to a remote agent.
function errorResult(err) {
  const code = typeof err?.code === 'string' && /^[a-z][a-z0-9_]{1,40}$/.test(err.code) ? err.code : 'internal_error';
  const message = code === 'internal_error' ? 'The shop computer hit an unexpected error.' : String(err.message || code).slice(0, 300);
  const extra = {};
  if (code === 'catalog_conflict' && err.current) extra.current = err.current;
  if (typeof err?.carrierContacted === 'boolean') extra.outcomeUnknown = err.carrierContacted;
  else if (typeof err?.outcomeUnknown === 'boolean') extra.outcomeUnknown = err.outcomeUnknown;
  if (typeof err?.retryable === 'boolean') extra.retryable = err.retryable;
  if (Number.isInteger(err?.textLinesOmitted)) extra.textLinesOmitted = err.textLinesOmitted;
  if (err?.limits && typeof err.limits === 'object') extra.limits = err.limits;
  return toolError(code, message, extra);
}

function sanitizeDraft(args) {
  const out = {};
  for (const key of DRAFT_KEYS) if (args[key] !== undefined) out[key] = args[key];
  if (typeof args.expressReason === 'string') {
    out.expressReason = args.expressReason.slice(0, 200);
  } else if (args.expressReason && typeof args.expressReason === 'object' && typeof args.expressReason.text === 'string') {
    out.expressReason = {text: args.expressReason.text.slice(0, 200)};
  }
  if (typeof args.packingListText === 'string') {
    out.packingListText = args.packingListText.slice(0, 4000);
  }
  const recipient = args.recipient && typeof args.recipient === 'object' ? args.recipient : {};
  out.recipient = {};
  for (const key of RECIPIENT_KEYS) if (typeof recipient[key] === 'string') out.recipient[key] = recipient[key].slice(0, key === 'address' ? 300 : 60);
  if (out.recipient.mobile && !out.recipient.phone) out.recipient.phone = out.recipient.mobile;
  if (Array.isArray(args.items)) {
    out.items = args.items.slice(0, 20).filter(item => item && (typeof item === 'string' || typeof item.name === 'string')).map(item => (
      typeof item === 'string' ? item.slice(0, 80) : {name: item.name.slice(0, 60), qty: Number.isInteger(item.qty) ? item.qty : 1}
    ));
  }
  if (typeof out.reference === 'string') out.reference = out.reference.slice(0, 64);
  return out;
}

export class RemoteMcpHost {
  constructor({watcher}) {
    this.watcher = watcher;
    this.engine = watcher.engine;
    this.dataDir = watcher.dataDir;
    this.file = runtimePaths(watcher.dataDir).remoteStateFile;
    this.inflight = new Map();
  }

  // --- persisted replay cache (draftId -> result) ---
  async readState() {
    try {
      const state = JSON.parse(await readFile(this.file, 'utf8'));
      return {drafts: state.drafts || {}, cancels: state.cancels || {}, commits: state.commits || {}, labels: state.labels || {}};
    } catch (err) {
      if (err?.code === 'ENOENT') return {drafts: {}, cancels: {}, commits: {}, labels: {}};
      throw err;
    }
  }

  async updateState(fn) {
    return withLocalLockRetry(this.dataDir, 'remote', async () => {
      const state = await this.readState();
      const result = await fn(state);
      const cutoff = Date.now() - STATE_TTL_MS;
      for (const table of [state.drafts, state.cancels, state.commits, state.labels]) {
        for (const [id, entry] of Object.entries(table)) if ((entry.at || 0) < cutoff) delete table[id];
      }
      await atomicWriteJson(this.file, state, 0o600);
      return result;
    });
  }

  // Startup: a commit that never finished may or may not have booked.
  async recover() {
    await this.updateState(state => {
      for (const entry of Object.values(state.commits)) {
        if (entry.state === 'in_progress') Object.assign(entry, {state: 'book_uncertain', error: 'interrupted_before_result'});
        if (entry.print?.state === 'queued' || entry.print?.state === 'printing') entry.print = {...entry.print, state: entry.print.state === 'printing' ? 'print_uncertain' : 'not_printed'};
      }
    });
  }

  // --- dispatch ---
  async call({name, args = {}, scopes = [], agentId = null}) {
    const needed = requiredRemoteScopes(name, args);
    if (!needed) return toolError('unknown_tool', `Tool ${String(name).slice(0, 64)} is not available remotely.`);
    if (!AGENT_ID_RE.test(agentId || '')) return toolError('validation_error', 'Missing agent identity.');
    const missing = needed.filter(scope => !scopes.includes(scope));
    if (missing.length) return toolError('insufficient_scope', 'This AI connection lacks the scope this tool needs.', {scope: missing.join(' ')});
    if (!args || typeof args !== 'object' || Array.isArray(args)) return toolError('validation_error', 'arguments must be an object.');
    try {
      return await this.run(name, args, {agentId, scopes});
    } catch (err) {
      return errorResult(err);
    }
  }

  async run(name, args, ctx) {
    const engine = this.engine;
    switch (name) {
      case 'couriermcp_status': return toolResult(await this.status());
      case 'couriermcp_resolve_hk_district': return toolResult((await engine.resolveHkDistrict(String(args.address || '').slice(0, 300))).result);
      case 'couriermcp_sf_search_points': return toolResult(await engine.searchSfPoints({
        code: typeof args.code === 'string' ? args.code.slice(0, 24) : '',
        query: typeof args.query === 'string' ? args.query.slice(0, 100) : '',
        district: typeof args.district === 'string' ? args.district.slice(0, 40) : '',
        type: typeof args.type === 'string' ? args.type.slice(0, 16) : 'all',
        limit: args.limit != null ? Number(args.limit) : 10,
      }));
      case 'couriermcp_products_list': return toolResult(await engine.products.list());
      case 'couriermcp_products_save': return toolResult(await engine.products.save({baseRev: args.baseRev, items: args.items}));
      case 'couriermcp_orders_recent': return toolResult(await this.ordersRecent(args));
      case 'couriermcp_shipment_track': {
        const {carrier, waybillNo, appointmentNo, jobKey, lookupKind, channel, page} = args;
        const trackArgs = {
          carrier,
          waybillNo,
          appointmentNo,
          ...(typeof jobKey === 'string' ? {jobKey: jobKey.slice(0, 120)} : {}),
          ...(lookupKind !== undefined ? {lookupKind} : {}),
          ...(typeof channel === 'string' ? {channel: channel.slice(0, 20)} : {}),
          ...(page !== undefined ? {page} : {}),
        };
        const out = typeof engine.shipmentTrack === 'function'
          ? await engine.shipmentTrack(trackArgs)
          : await engine.trackShipment(trackArgs);
        return toolResult(out?.result ?? out);
      }
      case 'couriermcp_shipment_draft': return this.draft(args, ctx);
      case 'couriermcp_shipment_commit': return this.commit(args, ctx);
      case 'couriermcp_cancel_preview': return this.cancelPreview(args, ctx);
      case 'couriermcp_cancel_commit': return this.cancelCommit(args, ctx);
      case 'couriermcp_approve_order':
      case 'couriermcp_cancel_order':
      case 'couriermcp_reprint_order': return this.orderOp(name, args);
      case 'couriermcp_shipment_print': return this.printShipment(args, ctx);
      case 'couriermcp_create_order_link': return this.createLink(args);
      case 'couriermcp_shipment_list': return toolResult(await this.shipmentList(args, ctx));
      case 'couriermcp_auth_status': return toolResult(await this.authStatus(args));
      case 'couriermcp_label_preview': return this.labelPreview(args, ctx);
      case 'couriermcp_label_print': return this.labelPrint(args, ctx);
      case 'couriermcp_batch_add': return toolResult(await engine.batchAdd(sanitizeDraft(args), {scope: scopeOf(ctx.agentId), source: 'remote_mcp'}));
      case 'couriermcp_batch_remove': {
        const itemId = typeof args.itemId === 'string' ? args.itemId.slice(0, 40) : null;
        return toolResult(await engine.batchRemove({itemId, clearRemovable: args.clearRemovable === true}, {scope: scopeOf(ctx.agentId)}));
      }
      case 'couriermcp_batch_review': return this.batchReview(args, ctx);
      case 'couriermcp_batch_commit': return this.batchCommit(args, ctx);
      default: return toolError('unknown_tool', 'Tool is not available remotely.');
    }
  }

  // --- read-only views (no local paths, masked names) ---
  async authStatus({channel = null, carrier = null, courier = null} = {}) {
    const channels = await this.engine.sessions.assessChannels();
    const filterCarrier = carrier || courier || null;
    const out = {};
    for (const [name, view] of Object.entries(channels)) {
      if (channel && name !== channel) continue;
      if (filterCarrier && !name.startsWith(`${filterCarrier}.`)) continue;
      out[name] = {active: Boolean(view.active), session_expires_at: view.session_expires_at};
    }
    return {channels: out};
  }

  async shipmentList({carrier = null, channel = null, page = 1, limit = 20} = {}, {agentId}) {
    const {commits} = await this.readState();
    const scope = scopeOf(agentId);
    const rows = [];
    for (const [draftId, entry] of Object.entries(commits)) {
      if (entry.agentId !== agentId || (carrier && entry.carrier !== carrier)) continue;
      rows.push({source: 'remote_booking', draftId, carrier: entry.carrier, state: entry.state, waybillNo: entry.waybillNo || null,
        quoteHkd: entry.quoteHkd ?? null, print: entry.print?.state || null, recipient: entry.recipient || null, updatedAt: entry.updatedAt || new Date(entry.at).toISOString()});
    }
    for (const item of visibleItems((await this.engine.batch.load()).items, scope)) {
      if (carrier && item.carrier !== carrier) continue;
      const view = this.engine.batchItemView(item, {redact: true});
      rows.push({source: 'batch', ...view, print: item.print?.state || null, updatedAt: item.updatedAt || item.addedAt});
    }
    const filtered = channel && channel !== 'auto' && channel !== 'local'
      ? rows.filter(row => !row.channel || row.channel === channel || row.channel.endsWith(`.${channel}`) || (channel === 'web' && row.channel === 'jd.web_send'))
      : rows;
    filtered.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const max = Number.isInteger(limit) ? Math.min(50, Math.max(1, limit)) : 20;
    const pageNum = Number.isInteger(page) && page >= 1 ? page : 1;
    const offset = (pageNum - 1) * max;
    return {shipments: filtered.slice(offset, offset + max), total: filtered.length};
  }

  /** A remote connection may only render labels for waybills it booked itself. */
  async ownedBooking(waybillNo, agentId) {
    const {commits} = await this.readState();
    const owned = Object.entries(commits).find(([, entry]) => entry.agentId === agentId && entry.state === 'booked' && entry.waybillNo === waybillNo);
    if (owned) {
      const preview = await this.engine.safety.getPreview(owned[0]);
      const shipment = preview?.payload?.shipment || {};
      const pickupPoint = preview?.payload?.workerPrepared?.pickupPoint || null;
      const recipient = shipment.recipient ? {...shipment.recipient, ...(pickupPoint ? {pickupPoint} : {})} : null;
      return {carrier: owned[1].carrier, appointmentNo: owned[1].appointmentNo || null, recipient, reference: shipment.reference || null, items: shipment.items || []};
    }
    const item = visibleItems((await this.engine.batch.load()).items, scopeOf(agentId)).find(row => row.state === 'booked' && row.waybillNo === waybillNo);
    if (item) {
      const recipient = item.shipment?.recipient ? {...item.shipment.recipient, ...(item.pickupPoint ? {pickupPoint: item.pickupPoint} : {})} : null;
      return {carrier: item.carrier, appointmentNo: item.appointmentNo || null, recipient, reference: item.reference, items: item.packing || []};
    }
    return null;
  }

  async rememberLabel(printPreviewId, agentId, waybillNo) {
    await this.updateState(state => { state.labels[sha256Hex(printPreviewId)] = {agentId, waybillNo, at: Date.now()}; });
  }

  async previewView(preview, {includeThumbnail = true} = {}) {
    const {sheet, thumbnailPngBase64, thumbnailMimeType, ...rest} = preview;
    const view = {...rest};
    let image = null;
    let mimeType = thumbnailMimeType || 'image/png';
    if (!includeThumbnail) {
      return {view, image: null, mimeType: null};
    }
    if (typeof thumbnailPngBase64 === 'string' && thumbnailPngBase64.length > 0) {
      if (Buffer.byteLength(thumbnailPngBase64, 'base64') <= REMOTE_PREVIEW_IMAGE_MAX) {
        image = thumbnailPngBase64;
      } else {
        view.imageOmitted = 'too_large';
      }
    } else if (sheet) {
      try {
        const info = await stat(sheet);
        if (info.size <= REMOTE_PREVIEW_IMAGE_MAX) image = (await readFile(sheet)).toString('base64');
        else view.imageOmitted = 'too_large';
      } catch {
        view.imageOmitted = 'unavailable';
      }
    }
    return {view, image, mimeType};
  }

  async labelPreview(args, {agentId}) {
    const waybillNo = args.waybillNo;
    if (typeof waybillNo !== 'string' || !WAYBILL_RE.test(waybillNo)) return toolError('invalid_waybill', 'waybillNo must be 10-20 upper-case letters or digits.');
    const owned = await this.ownedBooking(waybillNo, agentId);
    if (!owned || (args.carrier && args.carrier !== owned.carrier)) return toolError('not_found', 'No booking from this connection has that waybill number.');
    if (typeof this.watcher.printer?.labelPreview !== 'function') return toolError('printer_not_ready', 'Label preview is not available on the shop computer.');
    const items = Array.isArray(args.items) ? args.items.filter(item => typeof item === 'string').slice(0, 40).map(item => item.slice(0, 80)) : owned.items;
    const includeThumbnail = args.includeThumbnail !== false;
    const preview = await this.watcher.printer.labelPreview({
      carrier: owned.carrier,
      waybillNo,
      appointmentNo: owned.appointmentNo,
      items,
      ...(typeof args.packingListText === 'string' ? {packingListText: args.packingListText.slice(0, 4000)} : {}),
      recipient: owned.recipient,
      reference: owned.reference,
      freshLabel: args.freshLabel === true || owned.carrier !== 'jd',
      includeThumbnail,
    });
    await this.rememberLabel(preview.printPreviewId, agentId, waybillNo);
    const {view, image, mimeType} = await this.previewView(preview, {includeThumbnail});
    const result = toolResult(view);
    if (image) result.content.push({type: 'image', data: image, mimeType: mimeType || 'image/png'});
    return result;
  }

  /** Validates up front (owner, signature, truncation), then queues the paper; never waits for it. */
  async labelPrint({printPreviewId, acknowledgeTruncatedLines = null}, {agentId}) {
    if (typeof printPreviewId !== 'string' || printPreviewId.length > 1200) return toolError('validation_error', 'printPreviewId must come from couriermcp_label_preview.');
    const owner = (await this.readState()).labels[sha256Hex(printPreviewId)];
    if (!owner || owner.agentId !== agentId) return toolError('not_found', 'No label preview from this connection has that printPreviewId.');
    const payload = await verifyPrintPreviewId(this.dataDir, printPreviewId);
    assertTruncationAcknowledged(payload, acknowledgeTruncatedLines);
    if (!(await this.watcher.printerReady())) return toolResult({waybillNo: payload.waybillNo, print: {state: 'not_printed', reason: 'printer_not_ready'}});
    this.watcher.enqueue(`print:${payload.waybillNo}`, async () => {
      let print;
      try {
        const out = await this.watcher.printer.labelPrint({printPreviewId, acknowledgeTruncatedLines});
        print = out?.printed === false ? {state: 'not_printed', reason: out.reason || 'not_printed'} : {state: 'printed'};
      } catch (err) {
        print = err?.code === 'print_uncertain' || err?.code === 'print_job_required' ? {state: 'print_uncertain', error: err.code} : {state: 'not_printed', reason: String(err?.code || 'print_failed').slice(0, 60)};
      }
      await this.updateState(state => {
        const entry = state.labels[sha256Hex(printPreviewId)];
        if (entry) entry.print = {...print, at: new Date().toISOString()};
      });
    });
    return toolResult({waybillNo: payload.waybillNo, print: {state: 'queued'}});
  }

  // --- batch (scoped to this connection's items) ---
  async batchReview({printMode = 'none'} = {}, {agentId}) {
    if (printMode !== 'none' && printMode !== 'preview') return toolError('print_mode_not_remote', 'Remote batches support printMode none or preview; paper printing of a batch is local only.');
    return toolResult(await this.engine.batchReview({printMode}, {scope: scopeOf(agentId), allowPaper: false, redact: true}));
  }

  async batchCommit({batchReviewId, failFast}, {agentId}) {
    if (typeof batchReviewId !== 'string' || batchReviewId.length > 600) return toolError('validation_error', 'batchReviewId must come from couriermcp_batch_review.');
    const config = await this.engine.getConfig();
    const printer = typeof this.watcher.printer?.labelPreview === 'function' ? this.watcher.printer : null;
    const result = await this.engine.batchCommit(
      {batchReviewId, ...(typeof failFast === 'boolean' ? {failFast} : {})},
      {scope: scopeOf(agentId), remoteLimits: config.remoteLimits, printer},
    );
    for (const row of result.rows || []) if (row.printPreviewId && !result.replayed) await this.rememberLabel(row.printPreviewId, agentId, row.waybillNo);
    return toolResult(result);
  }

  async status() {
    const config = await this.engine.getConfig();
    const sessions = await this.engine.sessions.assessStatus();
    return {
      shopName: config.shopName || '',
      approvalMode: config.approvalMode,
      carriers: carrierStatusView(sessions),
      printerReady: await this.watcher.printerReady(),
      remoteLimits: config.remoteLimits,
      remoteUsageToday: await this.engine.safety.readCounter('remote_mcp'),
    };
  }

  async ordersRecent({limit = 10} = {}) {
    const max = Number.isInteger(limit) ? Math.min(50, Math.max(1, limit)) : 10;
    const orders = [];
    for (const job of await this.watcher.listInbox()) {
      let recipient = null;
      if (job.envelope) {
        try {
          const payload = validateCustomerPayload(await this.watcher.decryptOrder(job));
          const district = job.pickupPoint?.hkDistrict18 || payload.district || null;
          recipient = {
            name: maskName(payload.name),
            district,
            ...(payload.deliveryMode === 'self_pickup' || job.pickupPoint ? {deliveryMode: 'self_pickup'} : {}),
          };
        } catch { /* unreadable envelope */ }
      }
      orders.push({
        type: 'link_order', linkId: job.linkId, state: job.state, carrier: job.carrier || null, waybillNo: job.waybillNo || null,
        quoteHkd: job.quoteHkd ?? null, print: job.print?.state || null, recipient, updatedAt: job.updatedAt || null,
      });
    }
    const {commits} = await this.readState();
    for (const [draftId, entry] of Object.entries(commits)) {
      orders.push({
        type: 'remote_booking', draftId, state: entry.state, carrier: entry.carrier || null, waybillNo: entry.waybillNo || null,
        quoteHkd: entry.quoteHkd ?? null, print: entry.print?.state || null, recipient: entry.recipient || null,
        updatedAt: entry.updatedAt || new Date(entry.at).toISOString(),
      });
    }
    orders.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return {orders: orders.slice(0, max)};
  }

  // --- drafts & commits ---
  async draft(args, {agentId}) {
    const draft = await this.engine.draftShipment(sanitizeDraft(args), {source: 'remote_mcp'});
    await this.updateState(state => { state.drafts[draft.draftId] = {agentId, at: Date.now()}; });
    return toolResult({draftId: draft.draftId, expiresAt: draft.expiresAt, carrier: draft.carrier, quote: draft.quote, summary: draft.summary});
  }

  async commit(args, ctx) {
    const draftId = args.draftId;
    if (!DRAFT_ID_RE.test(draftId || '')) return toolError('validation_error', 'draftId must come from couriermcp_shipment_draft.');
    const running = this.inflight.get(draftId);
    if (running) {
      await running.catch(() => {});
      return this.commit(args, ctx);
    }
    const work = this.commitOnce(draftId, args.print === true, ctx);
    this.inflight.set(draftId, work);
    try {
      return await work;
    } finally {
      this.inflight.delete(draftId);
    }
  }

  bookingView(draftId, entry, replayed) {
    return {
      draftId, carrier: entry.carrier, waybillNo: entry.waybillNo || null, appointmentNo: entry.appointmentNo || null,
      quoteHkd: entry.quoteHkd ?? null, replayed, print: entry.print || null,
    };
  }

  async replay(draftId, prior, wantPrint, ctx) {
    if (prior.state === 'booked') {
      let entry = prior;
      if (wantPrint && !['queued', 'printing', 'printed'].includes(prior.print?.state)) entry = await this.queuePrint(draftId, ctx);
      return toolResult(this.bookingView(draftId, entry, true));
    }
    if (prior.state === 'in_progress' || prior.state === 'book_uncertain') {
      return toolError('book_uncertain', 'A booking attempt for this draft may have reached the carrier. Check couriermcp_orders_recent or the carrier before creating a new draft.', {outcomeUnknown: true, retryable: false, replayed: true});
    }
    return toolError(prior.error || 'commit_failed', 'This draft already failed before reaching the carrier. Create a new draft.', {outcomeUnknown: false, retryable: false, replayed: true});
  }

  async commitOnce(draftId, wantPrint, ctx) {
    const {agentId} = ctx;
    const state = await this.readState();
    const prior = state.commits[draftId];
    if (prior) {
      if (prior.agentId !== agentId) return toolError('remote_commit_forbidden', 'This draft belongs to another connection.');
      return this.replay(draftId, prior, wantPrint, ctx);
    }
    const forbidden = () => toolError('remote_commit_forbidden', 'Only drafts this AI connection created with couriermcp_shipment_draft can be committed remotely.');
    if (state.drafts[draftId]?.agentId !== agentId) return forbidden();
    const preview = await this.engine.safety.getPreview(draftId);
    if (!preview || preview.kind !== 'draft' || preview.source !== 'remote_mcp') return forbidden();
    if (preview.status !== 'pending') return toolError('preview_already_used', 'This draft was already used. Create a new draft.');
    if (Date.now() > preview.expiresAt) return toolError('preview_expired', 'This draft expired. Create a new draft.');
    const quoteHkd = quoteAmountHkd(preview.payload?.workerPrepared?.quote);
    if (quoteHkd == null) return toolError('quote_missing', 'This draft has no quote, so it cannot be booked remotely. Ask the owner to book it on the shop computer.');

    const config = await this.engine.getConfig();
    try {
      await this.engine.safety.checkAndRecordAutoCommit({estimatedHkd: quoteHkd, autoLimits: config.remoteLimits, counter: 'remote_mcp'});
    } catch (err) {
      if (err.code === 'auto_limit_exceeded') {
        return toolError('remote_limit_exceeded', 'The shop owner\'s daily limit for AI bookings is reached. Ask the owner to book on the shop computer or raise remoteLimits.', {limits: config.remoteLimits, retryable: false});
      }
      throw err;
    }
    const carrier = preview.payload.carrier;
    const recipient = preview.payload.shipment?.recipient;
    const pickupPoint = preview.payload.workerPrepared?.pickupPoint || null;
    const base = {
      agentId,
      carrier,
      quoteHkd,
      recipient: recipient ? {
        name: maskName(recipient.name),
        district: pickupPoint?.hkDistrict18 || recipient.district || null,
        ...(pickupPoint ? {deliveryMode: 'self_pickup'} : {}),
      } : null,
      at: Date.now(),
    };
    await this.updateState(s => { s.commits[draftId] = {...base, state: 'in_progress'}; });

    let result;
    try {
      ({result} = await this.engine.commitShipment({draftId, auto: false}));
    } catch (err) {
      const uncertain = err.carrierContacted === true;
      if (!uncertain) await this.engine.safety.releaseAutoCommit({estimatedHkd: quoteHkd, counter: 'remote_mcp'});
      if (err.code === 'lock_busy') {
        await this.updateState(s => { delete s.commits[draftId]; });
        return toolError('shop_busy', 'The shop computer is busy with another booking. Retry in a few seconds.', {retryable: true});
      }
      await this.updateState(s => {
        s.commits[draftId] = {...base, state: uncertain ? 'book_uncertain' : 'failed', error: err.code || 'commit_failed', updatedAt: new Date().toISOString()};
      });
      return errorResult(err);
    }
    if (result?.state === 'book_rejected') {
      await this.engine.safety.releaseAutoCommit({estimatedHkd: quoteHkd, counter: 'remote_mcp'});
      await this.updateState(s => {
        s.commits[draftId] = {...base, state: 'failed', error: result.reason || 'book_rejected', updatedAt: new Date().toISOString()};
      });
      return toolError('book_rejected', String(result.message || result.reason || 'The carrier rejected this booking.').slice(0, 300), {outcomeUnknown: false, retryable: false});
    }
    if (result?.state === 'book_uncertain') {
      await this.updateState(s => {
        s.commits[draftId] = {...base, state: 'book_uncertain', error: result.reason || 'book_uncertain', updatedAt: new Date().toISOString()};
      });
      return toolError('book_uncertain', 'A booking attempt for this draft may have reached the carrier. Check before retrying.', {outcomeUnknown: true, retryable: false});
    }
    const entry = await this.updateState(s => {
      s.commits[draftId] = {
        ...base, state: 'booked', waybillNo: result?.waybillNo || null, appointmentNo: result?.appointmentNo || null,
        print: null, updatedAt: new Date().toISOString(),
      };
      return s.commits[draftId];
    });
    const booked = wantPrint ? await this.queuePrint(draftId, ctx) : entry;
    return toolResult(this.bookingView(draftId, booked, false));
  }

  async cancelPreview(args, {agentId}) {
    const {carrier, waybillNo, appointmentNo, jobKey, channel, pickupType, reason} = args;
    const cancelArgs = {
      carrier,
      waybillNo,
      appointmentNo,
      ...(typeof jobKey === 'string' ? {jobKey: jobKey.slice(0, 120)} : {}),
      ...(typeof channel === 'string' ? {channel: channel.slice(0, 20)} : {}),
      ...(typeof pickupType === 'string' ? {pickupType: pickupType.slice(0, 20)} : {}),
      reason: typeof reason === 'string' ? reason.slice(0, 100) : undefined,
    };
    const preview = typeof this.engine.cancelPreview === 'function'
      ? await this.engine.cancelPreview(cancelArgs)
      : await this.engine.previewCancel(cancelArgs);
    await this.updateState(state => { state.cancels[preview.cancelPreviewId] = {agentId, at: Date.now()}; });
    return toolResult(preview);
  }

  async cancelCommit({cancelPreviewId}, {agentId}) {
    if (!CANCEL_ID_RE.test(cancelPreviewId || '') || (await this.readState()).cancels[cancelPreviewId]?.agentId !== agentId) {
      return toolError('remote_commit_forbidden', 'Only cancel previews this AI connection created can be committed remotely.');
    }
    return toolResult((await this.engine.commitCancel({cancelPreviewId})).result);
  }

  // --- link orders ---
  async orderOp(name, {linkId}) {
    if (!LINK_ID_RE.test(linkId || '')) return toolError('validation_error', 'linkId must be 22 base64url characters.');
    const job = await this.watcher.readJob(linkId);
    if (!job) return toolError('not_found', 'That order has not reached the shop computer yet.');
    const op = {couriermcp_approve_order: 'order.approve', couriermcp_cancel_order: 'order.cancel', couriermcp_reprint_order: 'order.reprint'}[name];
    return toolResult(await this.watcher.orderOp(op, job, {via: 'remote'}));
  }

  async createLink(args) {
    const watcher = this.watcher;
    const config = await this.engine.getConfig();
    const rid = watcher.keys.rid || (await watcher.ensureRid());
    const carrier = args.carrier ?? 'default';
    if (!['sf', 'jd', 'default'].includes(carrier)) throw codeError('validation_error', 'carrier must be sf, jd or default.');
    const payMethod = args.payMethod ?? null;
    if (payMethod != null && payMethod !== 'sender' && payMethod !== 'receiver') throw codeError('validation_error', 'payMethod must be sender or receiver.');
    const hours = args.expiresInHours ?? 24;
    if (!Number.isInteger(hours) || hours < 1 || hours > 72) throw codeError('validation_error', 'expiresInHours must be 1-72.');
    if (args.note != null && (typeof args.note !== 'string' || args.note.length > 200)) throw codeError('validation_error', 'note must be at most 200 characters.');
    const catalog = await this.engine.products.list();
    const products = new Map((catalog.items || []).map(item => [item.id, item]));
    const items = (Array.isArray(args.items) ? args.items : []).slice(0, 20).map((item, index) => {
      const product = item?.productId ? products.get(item.productId) : null;
      const name = String(item?.name || product?.name || '').trim().slice(0, 60);
      if (!name) throw codeError('validation_error', `items[${index}].name is required.`);
      const qty = Number.isInteger(item?.qty) && item.qty >= 1 && item.qty <= 99 ? item.qty : 1;
      const weightGrams = Number.isInteger(item?.weightGrams) ? item.weightGrams : product?.weightGrams;
      return {name, qty, ...(Number.isInteger(weightGrams) && weightGrams >= 1 && weightGrams <= 70000 ? {weightGrams} : {}), ...(product?.sku ? {sku: String(product.sku).slice(0, 40)} : {})};
    });
    const effectiveCarrier = carrier === 'default' ? (config.defaultCarrier || 'sf') : carrier;
    const effectivePay = payMethod || (effectiveCarrier === 'jd' ? (config.jd?.defaultPayMethod || 'sender') : 'sender');
    if (effectiveCarrier === 'jd' && (effectivePay === 'receiver' || effectivePay === 'cash')) {
      const totalGrams = items.reduce((sum, item) => sum + (item.weightGrams || 0) * item.qty, 0);
      if (totalGrams <= 0) {
        throw codeError('validation_error', 'JD receiver-pay / cash order links require at least one item with weightGrams (e.g. 500).');
      }
    }
    const secret = randomId22();
    const link = {
      linkId: await computeLinkId(secret), kid: watcher.keys.kid, expiresAt: Date.now() + hours * 3600000,
      carrier, payMethod, autoPrintRequested: false, note: args.note || null, items,
    };
    const macB64u = await signLinkMac(await importHmacKey(fromB64u(watcher.keys.pcLinkKeyB64u)), rid, 'pc', link);
    await watcher.post('/v1/links/create', {createdBy: 'pc', macB64u, link});
    const base = String(config.webUrl || 'https://couriermcp.com').replace(/\/+$/, '');
    return toolResult({url: `${base}/order.html#t=${rid}.${secret}`, linkId: link.linkId, expiresAt: new Date(link.expiresAt).toISOString(), carrier, items});
  }

  // --- printing (always queued; the reply never waits for paper) ---
  async queuePrint(draftId, ctx) {
    if (!ctx.scopes.includes('mcp:print')) {
      return this.setPrint(draftId, {state: 'not_printed', reason: 'insufficient_scope'});
    }
    if (!(await this.watcher.printerReady())) return this.setPrint(draftId, {state: 'not_printed', reason: 'printer_not_ready'});
    const entry = await this.setPrint(draftId, {state: 'queued', at: new Date().toISOString()});
    this.watcher.enqueue(`print:${entry.waybillNo || draftId}`, () => this.runPrint(draftId));
    return entry;
  }

  async setPrint(draftId, print) {
    return this.updateState(state => {
      const entry = state.commits[draftId];
      if (!entry) return null;
      entry.print = print;
      entry.updatedAt = new Date().toISOString();
      return entry;
    });
  }

  async runPrint(draftId) {
    const entry = (await this.readState()).commits[draftId];
    if (!entry || entry.state !== 'booked') return;
    const preview = await this.engine.safety.getPreview(draftId);
    const shipment = preview?.payload?.shipment || {};
    const pickupPoint = preview?.payload?.workerPrepared?.pickupPoint || null;
    const recipient = shipment.recipient ? {...shipment.recipient, ...(pickupPoint ? {pickupPoint} : {})} : null;
    await this.setPrint(draftId, {state: 'printing', at: new Date().toISOString()});
    const print = await this.watcher.printWaybill({
      carrier: entry.carrier, waybillNo: entry.waybillNo, appointmentNo: entry.appointmentNo,
      items: shipment.items || (shipment.cargoName ? [shipment.cargoName] : []), recipient,
      reference: shipment.reference || null, remark: shipment.remark || null,
    });
    await this.setPrint(draftId, print);
  }

  async printShipment({draftId, waybillNo}, ctx) {
    if (draftId != null) {
      if (!DRAFT_ID_RE.test(draftId)) return toolError('validation_error', 'draftId must come from couriermcp_shipment_draft.');
      const entry = (await this.readState()).commits[draftId];
      if (!entry || entry.agentId !== ctx.agentId) return toolError('not_found', 'No booking from this connection has that draftId.');
      if (entry.state !== 'booked') return toolError('not_booked', 'That draft is not booked.', {state: entry.state});
      if (['queued', 'printing', 'printed'].includes(entry.print?.state)) return toolResult({draftId, waybillNo: entry.waybillNo, print: entry.print});
      return toolResult({draftId, waybillNo: entry.waybillNo, print: (await this.queuePrint(draftId, ctx)).print});
    }
    if (typeof waybillNo !== 'string' || !WAYBILL_RE.test(waybillNo)) return toolError('invalid_waybill', 'waybillNo must be 10-20 upper-case letters or digits.');
    const {commits} = await this.readState();
    const ownedCommit = Object.entries(commits).find(([, entry]) => entry.agentId === ctx.agentId && entry.waybillNo === waybillNo && entry.state === 'booked');
    if (ownedCommit) return this.printShipment({draftId: ownedCommit[0]}, ctx);
    const owned = await this.ownedBooking(waybillNo, ctx.agentId);
    if (!owned) return toolError('not_found', 'No booking from this connection has that waybill number.');
    const journal = await new PrintJournal(this.dataDir).get(waybillNo);
    if (journal) return toolResult({waybillNo, print: {state: journal.state}});
    if (!(await this.watcher.printerReady())) return toolResult({waybillNo, print: {state: 'not_printed', reason: 'printer_not_ready'}});
    this.watcher.enqueue(`print:${waybillNo}`, () => this.watcher.printWaybill({
      carrier: owned.carrier,
      waybillNo,
      appointmentNo: owned.appointmentNo || null,
      items: owned.items || [],
      recipient: owned.recipient || null,
      reference: owned.reference || null,
    }));
    return toolResult({waybillNo, print: {state: 'queued'}});
  }
}
