import {createServer} from 'node:http';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {CLIENT_VERSION} from '../../core/config-store.mjs';
import {MCP_SUPPORTED_VERSIONS, createMcpSession} from '../mcp/protocol.mjs';

const REST_MAX_BODY_BYTES = 128 * 1024;
const MCP_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const SESSION_IDLE_MS = 30 * 60 * 1000; // 30 minutes
const MAX_SESSIONS = 64;

function safeBearerMatch(authHeader, expectedToken) {
  if (!authHeader || !expectedToken) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const a = Buffer.from(match[1].trim(), 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function acceptsJson(acceptHeader) {
  if (!acceptHeader) return true;
  const lower = String(acceptHeader).toLowerCase();
  return lower.includes('application/json') || lower.includes('*/*') || lower.includes('application/*');
}

async function readJsonBody(req, maxBytes = REST_MAX_BODY_BYTES, {allowEmpty = true} = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('payload_too_large');
      err.httpStatus = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    if (allowEmpty) return {};
    const err = new Error('empty_body');
    err.httpStatus = 400;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('invalid_json');
    err.httpStatus = 400;
    throw err;
  }
}

export function openApiSpec(port = 3781) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'CourierMCP Local REST API',
      version: CLIENT_VERSION,
      description: 'Loopback-only REST API for SF Express & JD Logistics HK. Never expose this port to public tunnels.',
    },
    servers: [{url: `http://127.0.0.1:${port}`}],
    components: {
      securitySchemes: {bearerAuth: {type: 'http', scheme: 'bearer'}},
    },
    security: [{bearerAuth: []}],
    paths: {
      '/health': {get: {summary: 'Basic local server health'}},
      '/api/v1/status': {get: {summary: 'Health, approvalMode, update state & session expiry status'}},
      '/api/v1/address/resolve-hk': {post: {summary: 'Resolve Hong Kong 18-district'}},
      '/api/v1/sf/points/search': {post: {summary: 'Search Hong Kong SF Express Smart Lockers, SF Stations, CVS & partner pickup points'}},
      '/api/v1/shipments/draft': {post: {summary: 'Create single-use shipment draft preview'}},
      '/api/v1/shipments/commit': {post: {summary: 'Commit a draftId to book shipment'}},
      '/api/v1/shipments/track': {post: {summary: 'Track waybill, events, order or list'}},
      '/api/v1/shipments/{waybill}/track': {get: {summary: 'Track a specific waybill by path parameter'}},
      '/api/v1/shipments/cancel/preview': {post: {summary: 'Create single-use cancel preview'}},
      '/api/v1/shipments/cancel/commit': {post: {summary: 'Commit cancelPreviewId and verify'}},
      '/api/v1/shipments/label/preview': {post: {summary: 'Render half-page A4 waybill + packing slip preview'}},
      '/api/v1/shipments/label/print': {post: {summary: 'Spool a previewed half-page A4 sheet by printPreviewId'}},
      '/api/v1/shipments/{waybill}/print': {post: {summary: 'Preview and spool half-page A4 waybill + packing slip for a waybill'}},
      '/mcp': {
        post: {summary: 'Loopback Streamable HTTP MCP 2025-06-18 / 2025-03-26 endpoint'},
        delete: {summary: 'Terminate an active MCP session by Mcp-Session-Id'},
      },
    },
  };
}

async function cleanupSessionActions(engine) {
  try {
    if (typeof engine?.actionManager?.shutdown === 'function') {
      await engine.actionManager.shutdown();
    } else if (typeof engine?._actions?.shutdown === 'function') {
      await engine._actions.shutdown();
    }
  } catch {}
}

/**
 * Listener #2: Hardened loopback-only API & Streamable HTTP MCP server (`127.0.0.1:3781`).
 * - Requires high-entropy local Bearer token on every route (`WWW-Authenticate: Bearer` on 401)
 * - Enforces exact-port localhost Host + Origin allowlist plus optional `allowedHosts` (e.g. Tailscale Serve)
 * - Implements spec-compliant Streamable HTTP `/mcp` with `Mcp-Session-Id` and `MCP-Protocol-Version`
 * - NEVER tunneled publicly
 */
export async function startLocalApiServer({
  engine,
  port = 3781,
  bearerToken,
  allowedHosts = [],
  sessionIdleMs = SESSION_IDLE_MS,
  maxSessions = MAX_SESSIONS,
  onSessionEnd = null,
}) {
  if (!bearerToken || bearerToken.length < 16) {
    throw new Error('local_api_bearer_token_required');
  }

  const configuredHosts = new Set(
    (Array.isArray(allowedHosts) ? allowedHosts : [])
      .map(h => String(h || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const mcpSessions = new Map(); // sessionId -> { session, lastUsedAt }

  function pruneExpiredSessions() {
    const cutoff = Date.now() - sessionIdleMs;
    for (const [sid, entry] of mcpSessions) {
      if (entry.lastUsedAt < cutoff) mcpSessions.delete(sid);
    }
  }

  function evictOldestIfFull() {
    while (mcpSessions.size >= maxSessions) {
      let oldestSid = null;
      let oldestAt = Infinity;
      for (const [sid, entry] of mcpSessions) {
        if (entry.lastUsedAt < oldestAt) {
          oldestAt = entry.lastUsedAt;
          oldestSid = sid;
        }
      }
      if (!oldestSid) break;
      mcpSessions.delete(oldestSid);
    }
  }

  function isHostAllowed(hostHeader, actualPort) {
    const host = String(hostHeader || '').trim().toLowerCase();
    if (!host) return false;
    if (host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}` || host === `[::1]:${actualPort}`) {
      return true;
    }
    if (actualPort === 80 && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]')) {
      return true;
    }
    if (configuredHosts.has(host)) return true;
    const hostnameOnly = host.replace(/:\d+$/, '');
    return configuredHosts.has(hostnameOnly);
  }

  function isOriginAllowed(originHeader, actualPort) {
    // Non-browser / native clients often omit Origin; Bearer auth is still enforced.
    if (!originHeader) return true;
    let parsed;
    try {
      parsed = new URL(originHeader);
    } catch {
      return false;
    }
    const originHost = parsed.host.toLowerCase();
    const originHostname = parsed.hostname.toLowerCase();
    if (parsed.protocol === 'http:') {
      if (originHost === `127.0.0.1:${actualPort}` || originHost === `localhost:${actualPort}` || originHost === `[::1]:${actualPort}`) {
        return true;
      }
      if (actualPort === 80 && (originHost === '127.0.0.1' || originHost === 'localhost' || originHost === '[::1]')) {
        return true;
      }
    }
    if (parsed.protocol === 'https:' && (configuredHosts.has(originHost) || configuredHosts.has(originHostname))) {
      return true;
    }
    return false;
  }

  const server = createServer(async (req, res) => {
    const actualPort = server.address()?.port || port;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    // 1. Authenticate every request first.
    if (!safeBearerMatch(req.headers.authorization, bearerToken)) {
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'WWW-Authenticate': 'Bearer',
      });
      res.end(JSON.stringify({ok: false, error: {code: 'unauthorized', message: 'Valid local Bearer token required'}}));
      return;
    }

    // 2. Host & Origin boundary check (exact-port loopback + configured allowedHosts).
    const host = req.headers.host || '';
    if (!isHostAllowed(host, actualPort)) {
      res.writeHead(403, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify({ok: false, error: {code: 'forbidden_host', message: 'Invalid Host header'}}));
      return;
    }

    if (!isOriginAllowed(req.headers.origin, actualPort)) {
      res.writeHead(403, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify({ok: false, error: {code: 'forbidden_origin', message: 'Cross-origin requests are blocked'}}));
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    } catch {
      res.writeHead(400, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify({ok: false, error: {code: 'bad_request', message: 'Invalid request URL'}}));
      return;
    }

    try {
      // --- Streamable HTTP MCP endpoint (/mcp) ---
      if (url.pathname === '/mcp') {
        pruneExpiredSessions();

        if (req.method === 'GET') {
          res.writeHead(405, {Allow: 'POST, DELETE'});
          res.end();
          return;
        }

        if (req.method === 'DELETE') {
          const sid = String(req.headers['mcp-session-id'] || '').trim();
          if (!sid) {
            res.writeHead(400, {'Content-Type': 'application/json; charset=utf-8'});
            res.end(JSON.stringify({ok: false, error: {code: 'missing_session_id', message: 'Mcp-Session-Id header is required'}}));
            return;
          }
          if (!mcpSessions.has(sid)) {
            res.writeHead(404, {'Content-Type': 'application/json; charset=utf-8'});
            res.end(JSON.stringify({ok: false, error: {code: 'session_not_found', message: 'Unknown or expired MCP session'}}));
            return;
          }
          mcpSessions.delete(sid);
          if (typeof onSessionEnd === 'function') {
            await Promise.resolve(onSessionEnd(sid, mcpSessions.size)).catch(() => {});
          }
          if (mcpSessions.size === 0) {
            await cleanupSessionActions(engine);
          }
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method !== 'POST') {
          res.writeHead(405, {Allow: 'POST, DELETE'});
          res.end();
          return;
        }

        if (!acceptsJson(req.headers.accept)) {
          res.writeHead(406, {'Content-Type': 'application/json; charset=utf-8'});
          res.end(JSON.stringify({ok: false, error: {code: 'not_acceptable', message: 'Accept header must allow application/json'}}));
          return;
        }

        const headerVer = String(req.headers['mcp-protocol-version'] || '').trim();
        if (headerVer && !MCP_SUPPORTED_VERSIONS.includes(headerVer)) {
          res.writeHead(400, {'Content-Type': 'application/json; charset=utf-8'});
          res.end(JSON.stringify({ok: false, error: {code: 'unsupported_protocol_version', message: `Unsupported MCP-Protocol-Version: ${headerVer}`}}));
          return;
        }

        const body = await readJsonBody(req, MCP_MAX_BODY_BYTES, {allowEmpty: false});

        if (Array.isArray(body)) {
          res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
          res.end(JSON.stringify({jsonrpc: '2.0', id: null, error: {code: -32600, message: 'JSON-RPC batch arrays are not supported'}}));
          return;
        }

        // `initialize` creates a new session and issues `Mcp-Session-Id`.
        if (body && typeof body === 'object' && body.method === 'initialize') {
          const session = createMcpSession(engine);
          const reply = await session.handleMessage(body);
          if (!reply) {
            res.writeHead(400);
            res.end();
            return;
          }
          if (reply.error) {
            res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
            res.end(JSON.stringify(reply));
            return;
          }
          evictOldestIfFull();
          const sid = randomBytes(24).toString('hex');
          mcpSessions.set(sid, {session, lastUsedAt: Date.now()});
          const version = session.getState().negotiatedVersion;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Mcp-Session-Id', sid);
          res.setHeader('MCP-Protocol-Version', version);
          res.writeHead(200);
          res.end(JSON.stringify(reply));
          return;
        }

        // Subsequent POST /mcp requests require a valid Mcp-Session-Id.
        const sid = String(req.headers['mcp-session-id'] || '').trim();
        if (!sid) {
          res.writeHead(400, {'Content-Type': 'application/json; charset=utf-8'});
          res.end(JSON.stringify({ok: false, error: {code: 'missing_session_id', message: 'Mcp-Session-Id header is required'}}));
          return;
        }
        const entry = mcpSessions.get(sid);
        if (!entry) {
          res.writeHead(404, {'Content-Type': 'application/json; charset=utf-8'});
          res.end(JSON.stringify({ok: false, error: {code: 'session_not_found', message: 'Unknown or expired MCP session'}}));
          return;
        }

        const negotiated = entry.session.getState().negotiatedVersion;
        if (headerVer && headerVer !== negotiated) {
          res.writeHead(400, {'Content-Type': 'application/json; charset=utf-8'});
          res.end(JSON.stringify({ok: false, error: {code: 'protocol_version_mismatch', message: `Expected MCP-Protocol-Version: ${negotiated}`}}));
          return;
        }

        entry.lastUsedAt = Date.now();
        const reply = await entry.session.handleMessage(body);
        res.setHeader('Mcp-Session-Id', sid);
        res.setHeader('MCP-Protocol-Version', negotiated);
        if (reply === null) {
          res.writeHead(202);
          res.end();
          return;
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.writeHead(200);
        res.end(JSON.stringify(reply));
        return;
      }

      // --- Local REST API endpoints (/health, /api/v1/*) ---
      res.setHeader('Content-Type', 'application/json; charset=utf-8');

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, version: CLIENT_VERSION}));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/openapi.json') {
        res.writeHead(200);
        res.end(JSON.stringify(openApiSpec(actualPort), null, 2));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/status') {
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, result: await engine.getStatus()}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/address/resolve-hk') {
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, ...(await engine.resolveHkDistrict(body.address))}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/sf/points/search') {
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, result: await engine.searchSfPoints(body)}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/shipments/draft') {
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, result: await engine.draftShipment(body, {source: 'rest'})}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/shipments/commit') {
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, ...(await engine.commitShipment(body))}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/shipments/track') {
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        const out = typeof engine.shipmentTrack === 'function' ? await engine.shipmentTrack(body) : await engine.trackShipment(body);
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, ...out}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/shipments/cancel/preview') {
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        const out = typeof engine.cancelPreview === 'function' ? await engine.cancelPreview(body) : await engine.previewCancel(body);
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, result: out}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/shipments/cancel/commit') {
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, ...(await engine.commitCancel(body))}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/shipments/label/preview') {
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, result: await engine.labelPreview(body)}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/shipments/label/print') {
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, result: await engine.labelPrint(body)}));
        return;
      }

      const trackMatch = req.method === 'GET' ? /^\/api\/v1\/shipments\/([A-Za-z0-9]{10,20})\/track$/.exec(url.pathname) : null;
      if (trackMatch) {
        const waybillNo = trackMatch[1].toUpperCase();
        const carrier = url.searchParams.get('carrier') || (waybillNo.startsWith('JD') ? 'jd' : 'sf');
        const out = typeof engine.shipmentTrack === 'function'
          ? await engine.shipmentTrack({carrier, waybillNo})
          : await engine.trackShipment({carrier, waybillNo});
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, ...out}));
        return;
      }

      const printMatch = req.method === 'POST' ? /^\/api\/v1\/shipments\/([A-Za-z0-9]{10,20})\/print$/.exec(url.pathname) : null;
      if (printMatch) {
        const waybillNo = printMatch[1].toUpperCase();
        const body = await readJsonBody(req, REST_MAX_BODY_BYTES);
        const carrier = body.carrier || (waybillNo.startsWith('JD') ? 'jd' : 'sf');
        const items = Array.isArray(body.items) ? body.items : Array.isArray(body.packingItems) ? body.packingItems : [];
        const preview = await engine.labelPreview({
          carrier,
          waybillNo,
          items,
          ...(body.packingListText != null ? {packingListText: body.packingListText} : {}),
          ...(body.recipient ? {recipient: body.recipient} : {}),
          ...(body.remark ? {remark: body.remark} : {}),
          includeThumbnail: false,
        });
        if (body.previewOnly === true) {
          res.writeHead(200);
          res.end(JSON.stringify({ok: true, result: preview}));
          return;
        }
        const printed = await engine.labelPrint({
          printPreviewId: preview.printPreviewId,
          acknowledgeTruncatedLines: body.acknowledgeTruncatedLines ?? null,
          allowReprint: Boolean(body.allowReprint),
        });
        res.writeHead(200);
        res.end(JSON.stringify({ok: true, result: printed}));
        return;
      }

      res.writeHead(404);
      res.end(JSON.stringify({ok: false, error: {code: 'not_found', message: `Unknown route: ${url.pathname}`}}));
    } catch (err) {
      const status = err.httpStatus || (err.code === 'subscription_required' ? 402 : err.code === 'validation_error' ? 400 : err.code === 'approval_required' || err.code === 'desk_chat_cannot_auto_commit' ? 403 : 500);
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.writeHead(status);
      }
      res.end(JSON.stringify({
        ok: false,
        error: {
          code: err.code || 'internal_error',
          message: err.message,
          upgradeUrl: err.upgradeUrl || undefined,
          manageUrl: err.manageUrl || undefined,
        },
      }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const addr = server.address();
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => {
      mcpSessions.clear();
      server.closeAllConnections?.();
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}

export const createRestServer = startLocalApiServer;
