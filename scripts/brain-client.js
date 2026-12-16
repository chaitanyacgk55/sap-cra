// scripts/brain-client.js
// Thin MCP (Model Context Protocol) client for the "s4pc-mcp" governance brain.
//
// The brain is an S/4HANA Public Cloud clean-core governance server exposed over
// MCP Streamable HTTP. It is reached in-cluster at BRAIN_MCP_URL (e.g.
// http://brain.s4pc.svc.cluster.local:3002/mcp) and authenticated with a bearer
// API key from BRAIN_API_KEY (both injected from the `brain-access` Secret).
//
// This module speaks raw JSON-RPC 2.0 over HTTP (no SDK dependency), mirroring the
// style of aicore-client.js. The transport is MCP "Streamable HTTP":
//   1. POST initialize            -> server returns an Mcp-Session-Id response header
//   2. POST notifications/initialized (with that session id)
//   3. POST tools/call ...        (reuse the session id on every subsequent call)
// Responses come back as Server-Sent Events (lines beginning "data: {json}"),
// even for a single unary call, so we parse both SSE framing and plain JSON.
//
// DESIGN RULE: the brain is an *enhancement*, never a hard dependency. Every public
// function degrades gracefully — if the brain is not configured, unreachable, or
// errors, callers get null/empty and the review proceeds unchanged. The brain's own
// instructions say exactly this: "If it is unavailable ... continue with the
// governance tools — they are independent."

const DEFAULT_TIMEOUT_MS = Number(process.env.BRAIN_TIMEOUT_MS || 30000);
const PROTOCOL_VERSION = '2025-06-18';

// ─── Configuration (from env / the brain-access Secret) ─────────────────────
function cfg() {
  return {
    url: process.env.BRAIN_MCP_URL || '',
    apiKey: process.env.BRAIN_API_KEY || '',
    // Auth defaults to the `x-api-key` header with NO scheme prefix. This is
    // required for in-cluster calls: the s4pc Istio mesh reserves the standard
    // `Authorization` header for JWT validation, so sending the opaque API key
    // there is rejected ("Jwt is not in the form of Header.Payload.Signature").
    // The brain app accepts `x-api-key` both through the mesh and via port-forward.
    // Both are still overridable via env if the brain changes its auth scheme.
    authHeader: process.env.BRAIN_AUTH_HEADER || 'x-api-key',
    authPrefix: process.env.BRAIN_AUTH_PREFIX != null ? process.env.BRAIN_AUTH_PREFIX : '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

function isBrainEnabled() {
  const c = cfg();
  return Boolean(c.url && c.apiKey);
}

// ─── Session state (module-level; one session per process is fine) ──────────
let sessionId = null;
let connected = false;
let idCounter = 0;
const nextId = () => ++idCounter;

function authHeaders() {
  const c = cfg();
  const h = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };
  h[c.authHeader] = `${c.authPrefix}${c.apiKey}`;
  if (sessionId) h['Mcp-Session-Id'] = sessionId;
  return h;
}

// Parse an MCP HTTP response body that may be SSE ("data: {...}") or plain JSON.
// Returns the first JSON-RPC message that carries a `result` or `error`.
function parseRpcBody(text) {
  const trimmed = (text || '').trimStart();
  const messages = [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    // Plain JSON body.
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch { /* fall through to SSE parse */ }
  }

  if (messages.length === 0) {
    // SSE framing: events separated by blank lines; one or more "data:" lines each.
    let dataBuf = [];
    const flush = () => {
      if (dataBuf.length) {
        const joined = dataBuf.join('\n');
        try { messages.push(JSON.parse(joined)); } catch { /* ignore non-JSON events */ }
        dataBuf = [];
      }
    };
    for (const line of (text || '').split(/\r?\n/)) {
      if (line.startsWith('data:')) dataBuf.push(line.slice(5).replace(/^ /, ''));
      else if (line === '') flush();
    }
    flush();
  }

  // Prefer a message that actually answers (has result or error).
  return messages.find(m => m && (m.result !== undefined || m.error !== undefined)) || messages[0] || null;
}

// One raw JSON-RPC POST. For notifications, pass { notification: true } (no id, no
// response body expected). Captures a new Mcp-Session-Id header when present.
async function rpc(method, params, { notification = false } = {}) {
  const c = cfg();
  const body = { jsonrpc: '2.0', method };
  if (!notification) body.id = nextId();
  if (params !== undefined) body.params = params;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), c.timeoutMs);
  let res;
  try {
    res = await fetch(c.url, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  // Capture / refresh the session id (initialize returns it here).
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;

  if (notification) {
    // 202 Accepted (or any 2xx) is success; there is no response payload.
    if (!res.ok && res.status !== 202) {
      const t = await res.text().catch(() => '');
      throw new Error(`brain ${method} failed: HTTP ${res.status} ${t.slice(0, 200)}`);
    }
    return null;
  }

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`brain ${method} failed: HTTP ${res.status} — ${text.slice(0, 300)}`);
  }
  const msg = parseRpcBody(text);
  if (!msg) throw new Error(`brain ${method}: could not parse response (${text.slice(0, 200)})`);
  if (msg.error) throw new Error(`brain ${method} error: ${msg.error.message || JSON.stringify(msg.error)}`);
  return msg.result;
}

// Open (or reuse) the MCP session.
async function connect() {
  if (connected) return;
  await rpc('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'sap-code-reviewer', version: '1.0.0' },
  });
  // Best-effort initialized notification; some servers require it before tools/call.
  try { await rpc('notifications/initialized', undefined, { notification: true }); } catch { /* non-fatal */ }
  connected = true;
}

function resetSession() {
  sessionId = null;
  connected = false;
}

// Call a tool by name. Returns the MCP result object ({ content, structuredContent, isError }).
// Retries once on a session error (expired/rotated session id).
async function callTool(name, args = {}) {
  if (!isBrainEnabled()) throw new Error('brain not configured (BRAIN_MCP_URL / BRAIN_API_KEY unset)');
  const attempt = async () => {
    await connect();
    return rpc('tools/call', { name, arguments: args });
  };
  try {
    return await attempt();
  } catch (e) {
    const m = String(e.message || '');
    // A stale session typically surfaces as 400/404 mentioning "session".
    if (/session/i.test(m) || /HTTP 40[04]/.test(m)) {
      resetSession();
      return await attempt();
    }
    throw e;
  }
}

// Flatten an MCP tool result's content blocks into plain text.
function toolText(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  // Prefer structuredContent when present (already machine-shaped), else text blocks.
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    try { return JSON.stringify(result.structuredContent); } catch { /* fall through */ }
  }
  const blocks = Array.isArray(result.content) ? result.content : [];
  return blocks
    .map(b => (b && b.type === 'text' ? b.text : (typeof b === 'string' ? b : '')))
    .filter(Boolean)
    .join('\n')
    .trim();
}

// ─── Convenience wrappers for the tools the reviewer actually uses ───────────
// Each returns plain text (via toolText) and never throws to the caller beyond
// callTool's own errors — callers wrap these in try/catch and treat failure as "skip".

const checkObjectReleaseState = (object_name, object_type) =>
  callTool('check_object_release_state', object_type ? { object_name, object_type } : { object_name }).then(toolText);

const abapCloudLint = (code) =>
  callTool('abap_cloud_lint', { code }).then(toolText);

const searchReleasedApis = (query, area) =>
  callTool('search_released_apis', area ? { query, area } : { query }).then(toolText);

const searchReleasedBadis = (query, area) =>
  callTool('search_released_badis', area ? { query, area } : { query }).then(toolText);

const semanticSearch = (query, object_type, top_k) =>
  callTool('semantic_search', { query, ...(object_type ? { object_type } : {}), ...(top_k ? { top_k } : {}) }).then(toolText);

const searchBrain = (query, top_k) =>
  callTool('search_brain', { query, ...(top_k ? { top_k } : {}) }).then(toolText);

const extensibilityAdvisor = (requirement) =>
  callTool('extensibility_advisor', { requirement }).then(toolText);

const findSimilarDelivery = (description, top_k) =>
  callTool('find_similar_delivery', { description, ...(top_k ? { top_k } : {}) }).then(toolText);

const searchScopeItems = (query, limit) =>
  callTool('search_scope_items', { query, ...(limit ? { limit } : {}) }).then(toolText);

const lookupProcess = (scope_item) =>
  callTool('lookup_process', { scope_item }).then(toolText);

// Lightweight connectivity probe: does initialize succeed? (used by diagnostics)
async function ping() {
  if (!isBrainEnabled()) return { ok: false, reason: 'not-configured' };
  try {
    resetSession();
    await connect();
    return { ok: true, sessionId };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

module.exports = {
  isBrainEnabled,
  callTool,
  toolText,
  ping,
  checkObjectReleaseState,
  abapCloudLint,
  searchReleasedApis,
  searchReleasedBadis,
  semanticSearch,
  searchBrain,
  extensibilityAdvisor,
  findSimilarDelivery,
  searchScopeItems,
  lookupProcess,
};
