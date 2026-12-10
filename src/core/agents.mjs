import {randomB64u, sha256B64u} from './e2ee.mjs';

// Remote AI connections ("agents") for this shop. Pairing codes are minted by
// the Worker; static tokens are minted here and only their hash is uploaded.

export const AGENT_SCOPES = Object.freeze(['mcp:read', 'mcp:draft', 'mcp:commit', 'mcp:print', 'mcp:links']);
export const ACCESS_TOKEN_PREFIX = 'cmcp_mcp_';

function codeError(code, message) {
  return Object.assign(new Error(message), {code});
}

/** "mcp:read,mcp:draft" or "mcp:read mcp:draft" -> ordered scopes (null when absent). */
export function parseScopesArg(value) {
  if (value == null || value === true) return null;
  const wanted = new Set(String(value).split(/[\s,]+/).map(s => s.trim()).filter(Boolean));
  for (const scope of wanted) {
    if (!AGENT_SCOPES.includes(scope)) throw codeError('validation_error', `Unknown scope ${scope}. Use: ${AGENT_SCOPES.join(', ')}.`);
  }
  if (!wanted.size) throw codeError('validation_error', 'At least one scope is required.');
  return AGENT_SCOPES.filter(scope => wanted.has(scope));
}

function cleanLabel(label) {
  if (label == null || label === true) return null;
  return String(label).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || null;
}

async function agentsOp(watcher, op, agent = {}) {
  return watcher.post('/v1/relay/agents', {pcInstanceId: watcher.keys.pcInstanceId, op, agent});
}

/** One-time 8-character pairing code typed on the CourierMCP consent page (10 minutes). */
export async function createAgentLink({watcher, label = null, scopes = null}) {
  await watcher.ensureRid();
  const data = await agentsOp(watcher, 'create_code', {label: cleanLabel(label), ...(scopes ? {scopes} : {})});
  return {pairingCode: data.pairingCode, expiresAt: data.expiresAt, mcpUrl: data.mcpUrl, agent: data.agent};
}

/** Long-lived bearer for clients without OAuth. Shown once; the Worker stores only its hash. */
export async function createAgentToken({watcher, label = null, scopes = null}) {
  const rid = await watcher.ensureRid();
  const agentId = randomB64u(8);
  const secret = randomB64u(32);
  const data = await agentsOp(watcher, 'create_static', {
    agentId, label: cleanLabel(label), tokenHashB64u: await sha256B64u(secret), ...(scopes ? {scopes} : {}),
  });
  return {token: `${ACCESS_TOKEN_PREFIX}${data.rid || rid}.${agentId}.${secret}`, mcpUrl: data.mcpUrl, agent: data.agent};
}

export async function listAgents({watcher}) {
  return (await agentsOp(watcher, 'list')).agents;
}

export async function revokeAgent({watcher, agentId}) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(agentId || '')) throw codeError('validation_error', 'Usage: couriermcp agent revoke <agentId> (see `couriermcp agent list`).');
  return (await agentsOp(watcher, 'revoke', {agentId})).agents;
}

export async function revokeAllAgents({watcher}) {
  return (await agentsOp(watcher, 'revoke_all')).agents;
}
