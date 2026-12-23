// scripts/hana-logger.js
// Best-effort audit logging into the shared HDI container (growActive-tools-hdi):
//   - REVIEW_AUDIT    : one row per code review (logReview)
//   - AGENT_AUDIT_LOG : one row per agent execution (logAgentAudit)
// Uses the pure-JavaScript `hdb` driver (no native build — works on alpine).
//
// Credentials come from the HDI ServiceBinding Secret, injected as the single JSON
// env var HANA_CREDENTIALS (the binding uses secretKey: credentials). If the var is
// absent or a connection/insert fails, logging is skipped silently — it MUST never
// break or delay a review.

let hdb = null;
try { hdb = require('hdb'); } catch { /* dependency not installed — logging disabled */ }

function loadCreds() {
  const raw = process.env.HANA_CREDENTIALS;
  if (!raw) return null;
  try { return JSON.parse(raw); }
  catch (e) { console.warn('[hana] HANA_CREDENTIALS is not valid JSON:', e.message); return null; }
}

function isEnabled() {
  return Boolean(hdb && loadCreds());
}

function clientOptions(c) {
  // SAP HANA Cloud requires TLS. The binding provides the server CA in `certificate`.
  const opts = {
    host: c.host,
    port: Number(c.port),
    user: c.user,
    password: c.password,
    encrypt: true,
    sslValidateCertificate: process.env.HANA_SSL_VALIDATE !== 'false',
  };
  if (c.certificate) opts.ca = c.certificate;
  return opts;
}

function str(v, max) {
  if (v == null) return null;
  const s = String(v);
  return s.length > max ? s.slice(0, max) : s;
}
function int(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}
// The `hdb` driver rejects a JS Date for a TIMESTAMP parameter ("Wrong input for
// TIMESTAMP type"). Bind it as a 'YYYY-MM-DD HH:MM:SS.mmm' UTC string instead.
function tsStr(v) {
  const d = v ? new Date(v) : new Date();
  if (isNaN(d.getTime())) return null;
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' +
         p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) + '.' + p(d.getUTCMilliseconds(), 3);
}

// Generic best-effort INSERT. Returns a Promise that ALWAYS resolves (never rejects):
// { ok: true } on success, { ok: false, skipped|error } otherwise. Must never delay
// or fail the caller — audit logging is non-critical.
function execInsert(creds, sql, params) {
  return new Promise((resolve) => {
    let client;
    try { client = hdb.createClient(clientOptions(creds)); }
    catch (e) { resolve({ ok: false, error: 'createClient ' + e.message }); return; }

    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      try { client.end(); } catch { /* ignore */ }
      resolve(r);
    };
    // Guard against a hung connection holding things up.
    const timer = setTimeout(() => done({ ok: false, error: 'timeout' }), Number(process.env.HANA_TIMEOUT_MS || 8000));
    client.on('error', (e) => { clearTimeout(timer); done({ ok: false, error: 'client ' + e.message }); });

    client.connect((err) => {
      if (err) { clearTimeout(timer); done({ ok: false, error: 'connect ' + err.message }); return; }
      client.prepare(sql, (e1, stmt) => {
        if (e1) { clearTimeout(timer); done({ ok: false, error: 'prepare ' + e1.message }); return; }
        stmt.exec(params, (e2) => {
          clearTimeout(timer);
          if (e2) { done({ ok: false, error: 'exec ' + e2.message }); return; }
          done({ ok: true });
        });
      });
    });
  });
}

function qualify(creds, table) {
  return creds.schema ? `"${creds.schema}"."${table}"` : `"${table}"`;
}
function insertSql(table, cols) {
  return `INSERT INTO ${table} (${cols.map(c => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
}

// ── REVIEW_AUDIT: one row per code review ──────────────────────────────────
const REVIEW_COLS = [
  'REVIEWED_AT', 'PROJECT', 'TECHNOLOGIES', 'TOTAL_FINDINGS', 'HIGH', 'MEDIUM',
  'LOW', 'BLOCKS_TRANSPORT', 'SUGGESTED_APPROACH', 'BRAIN_USED', 'CACHED',
  'SOURCE_HASH', 'REVIEWER',
];
function logReview(rec) {
  const creds = loadCreds();
  if (!hdb || !creds) return Promise.resolve({ ok: false, skipped: 'hana-not-configured' });
  const params = [
    tsStr(rec.reviewedAt),
    str(rec.project, 128),
    str((rec.technologies || []).join(','), 256),
    int(rec.total),
    int(rec.high),
    int(rec.medium),
    int(rec.low),
    int(rec.blocksTransport),
    str(rec.suggestedApproach, 32),
    Boolean(rec.brainUsed),
    Boolean(rec.cached),
    str(rec.sourceHash, 64),
    str(rec.reviewer, 256),
  ];
  return execInsert(creds, insertSql(qualify(creds, 'REVIEW_AUDIT'), REVIEW_COLS), params);
}

// ── AGENT_AUDIT_LOG: one row per agent execution (shared across growActive agents) ──
// "USER" and "TIMESTAMP" are HANA reserved words but valid as quoted identifiers.
// ID is an identity column (auto-populated), so it is omitted from the INSERT.
const AGENT_COLS = ['USER', 'AGENT_NAME', 'LLM_MODEL', 'TOKEN_CONSUMPTION', 'TIMESTAMP', 'MESSAGE'];
function logAgentAudit(rec) {
  const creds = loadCreds();
  if (!hdb || !creds) return Promise.resolve({ ok: false, skipped: 'hana-not-configured' });
  const params = [
    str(rec.user, 256),
    str(rec.agentName, 128),
    str(rec.llmModel, 64),
    int(rec.tokens),
    tsStr(rec.timestamp),
    str(rec.message, 200),
  ];
  return execInsert(creds, insertSql(qualify(creds, 'AGENT_AUDIT_LOG'), AGENT_COLS), params);
}

module.exports = { isEnabled, logReview, logAgentAudit };
