// Shared fakes for relay tests: an in-memory relay Worker, a simulated paired
// phone (browser-equivalent crypto), and a recording printer.
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDefaultConfig} from '../src/core/config-store.mjs';
import {CourierEngine} from '../src/core/engine.mjs';
import * as E from '../src/core/e2ee.mjs';

const json = data => new Response(JSON.stringify(data), {status: 200, headers: {'content-type': 'application/json'}});

export const RID = 'RidRidRidRidRidRidRid0';

export class FakeRelay {
  constructor({quote = {amountHkd: 36}, commitError = null} = {}) {
    this.calls = [];
    this.orders = [];
    this.rpcs = [];
    this.replies = new Map();
    this.phoneOps = [];
    this.acks = [];
    this.statuses = [];
    this.quote = quote;
    this.commitError = commitError;
    this.onAck = null;
    this.mcpCalls = [];
    this.mcpReplies = new Map();
    this.agentOps = [];
    this.linkCreates = [];
    this.labelRequests = 0;
    this.fetch = this.fetch.bind(this);
  }

  async fetch(url, init = {}) {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    this.calls.push({path, body, headers: init.headers});
    if (path === '/v1/relay/poll') {
      const take = body.maxOrders === 0 ? 0 : 10;
      return json({
        ok: true, serverTime: Date.now(), rid: RID, pcKeyStatus: 'ok', orders: this.orders.splice(0, take),
        rpcs: take ? this.rpcs.splice(0) : [], mcpCalls: take ? this.mcpCalls.splice(0) : [],
      });
    }
    if (path === '/v1/relay/ack') {
      if (this.onAck) await this.onAck(body);
      this.acks.push(...(body.acks || []));
      this.statuses.push(...(body.statuses || []));
      return json({ok: true, acked: (body.acks || []).map(a => a.linkId), stale: [], statusesStored: (body.statuses || []).length});
    }
    if (path === '/v1/relay/rpc-reply') {
      this.replies.set(body.rpcId, body.box);
      return json({ok: true, delivered: true});
    }
    if (path === '/v1/relay/mcp-reply') {
      this.mcpReplies.set(body.callId, body.result);
      return json({ok: true, delivered: true});
    }
    if (path === '/v1/relay/agents') {
      this.agentOps.push(body);
      const agent = {agentId: body.agent?.agentId || 'AgentAgent1', label: body.agent?.label || null, kind: body.op === 'create_static' ? 'static' : 'oauth', scopes: body.agent?.scopes || ['mcp:read', 'mcp:draft', 'mcp:commit', 'mcp:print', 'mcp:links'], state: 'active'};
      if (body.op === 'create_code') return json({ok: true, agent: {...agent, state: 'pending'}, pairingCode: 'ABCD-EFGH', expiresAt: Date.now() + 600000, mcpUrl: 'https://api.example.test/mcp', authorizationServer: 'https://api.example.test'});
      if (body.op === 'create_static') return json({ok: true, agent, rid: RID, mcpUrl: 'https://api.example.test/mcp'});
      return json({ok: true, agents: body.op === 'list' ? [agent] : []});
    }
    if (path === '/v1/links/create') {
      this.linkCreates.push(body);
      return json({ok: true, linkId: body.link.linkId, expiresAt: body.link.expiresAt});
    }
    if (path === '/v1/sf/label/prepare') {
      this.labelRequests++;
      return json({ok: true, action: 'http_request', stepToken: 'step_label', request: {id: 'sf_label_parse', method: 'POST', url: 'https://label.carrier.test/parse', headers: {}, body: '{}', localOnly: true}});
    }
    if (path === '/v1/relay/phones') {
      this.phoneOps.push(body);
      return json({ok: true, phones: []});
    }
    if (path === '/v1/sf/door/prepare' || path === '/v1/jd/app/prepare') {
      return json({ok: true, action: 'done', result: {quote: this.quote, summary: {carrier: 'sf'}}, commitToken: 'commit_tok'});
    }
    if (path === '/v1/sf/door/commit' || path === '/v1/jd/app/commit') {
      if (this.commitError) return new Response(JSON.stringify({ok: false, error: this.commitError}), {status: 429});
      return json({ok: true, action: 'done', result: {waybillNo: 'SF1688000001', appointmentNo: 'APPT0001'}});
    }
    return new Response(JSON.stringify({ok: false, error: {code: 'validation_error', message: `unexpected ${path}`}}), {status: 404});
  }
}

export class RecordingPrinter {
  constructor({ready = true} = {}) {
    this.isReady = ready;
    this.jobs = [];
  }
  async ready() { return this.isReady; }
  async print(job) { this.jobs.push(job); }
}

export async function makeShop({relay = new FakeRelay(), config: overrides = {}, sfSession = true, fetchImpl = async () => new Response('{}')} = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cmcp-relay-'));
  const config = {...createDefaultConfig(), apiUrl: 'http://127.0.0.1:8787', apiKey: 'cmcp_live_testkey', shopName: '阿May咖啡', ...overrides};
  const engine = new CourierEngine({dataDir, config, workerFetchImpl: relay.fetch, fetchImpl});
  if (sfSession) await engine.sessions.saveCookieJar('sf.website', [{name: 'loginUser', value: 'SENTINEL_SF_LOGIN_COOKIE_123'}]);
  return {dataDir, config, engine, relay};
}

/** A phone that paired from a QR URL, speaking the browser wire format. */
export class FakePhone {
  static async fromPairingUrl(url) {
    const payload = E.parsePairingUrl(url);
    const [rid, phoneId] = payload.phoneToken.slice(E.PHONE_TOKEN_PREFIX.length).split('.');
    const phone = new FakePhone();
    Object.assign(phone, {rid, phoneId, kid: payload.kid, token: payload.phoneToken});
    await phone.useRoot(payload.rootKeyB64u);
    return phone;
  }

  async useRoot(rootKeyB64u) {
    this.rootKeyB64u = rootKeyB64u;
    this.keys = await E.derivePhoneKeys(E.fromB64u(rootKeyB64u), this.rid, this.phoneId);
  }

  async rpcEntry(op, args = {}, {ts = Date.now(), rpcId = E.randomId22()} = {}) {
    const box = await E.encryptBox(this.keys.kP2c, E.rpcAad('p2c', this.rid, this.phoneId, rpcId), {v: 1, rpcId, phoneId: this.phoneId, ts, op, args});
    return {rpcId, phoneId: this.phoneId, deadlineAt: Date.now() + 8000, box};
  }

  async readReply(relay, rpcId, keys = this.keys) {
    const box = relay.replies.get(rpcId);
    if (!box) return null;
    return E.decryptBox(keys.kC2p, E.rpcAad('c2p', this.rid, this.phoneId, rpcId), box);
  }

  async call(watcher, relay, op, args, options) {
    const entry = await this.rpcEntry(op, args, options);
    const keys = this.keys;
    await watcher.handleWork({rpcs: [entry], orders: []});
    return this.readReply(relay, entry.rpcId, keys);
  }

  async makeLink({autoPrintRequested = false, items = [{name: '手沖咖啡濾杯禮盒', qty: 1, weightGrams: 800}], carrier = 'sf'} = {}) {
    const secret = E.randomId22();
    const link = {
      linkId: await E.computeLinkId(secret), kid: this.kid, expiresAt: Date.now() + 86400000, carrier,
      payMethod: 'sender', autoPrintRequested, note: null, items,
    };
    return {secret, link, macB64u: await E.signLinkMac(this.keys.kLink, this.rid, this.phoneId, link)};
  }
}

export async function customerOrder({phone, link, macB64u, publicKeyJwk, payload = {}}) {
  const envelope = await E.encryptCustomerOrder(publicKeyJwk, {rid: phone.rid, linkId: link.linkId, link, kid: link.kid}, {
    v: 1, name: '陳大文', phone: '91234567', district: 'kwun_tong', address: '觀塘道 1 號 10 樓 A 室', remark: '', submittedAt: Date.now(), ...payload,
  });
  return {
    linkId: link.linkId, leaseId: E.randomId22(), leaseUntil: Date.now() + 60000, deliveryCount: 1,
    createdBy: phone.phoneId, link, macB64u, envelope, submittedAt: Date.now(),
  };
}
