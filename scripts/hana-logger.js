// scripts/hana-logger.js
// Best-effort audit logging of each review into the HDI container's REVIEW_AUDIT
// table. Uses the pure-JavaScript `hdb` driver (no native build — works on the
// node:20-alpine runtime image, unlike @sap/hana-client which needs glibc).
//
// Credentials come from the HDI ServiceBinding Secret, injected as the single
// JSON env var HANA_CREDENTIALS (the binding uses secretKey: credentials). If the
// var is absent or a connection/insert fails, logging is skipped silently — it
// MUST never break or delay a review.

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
// The `hdb` driver rejects a JS Date for a TIMESTAMP parameter ("Wrong input for
// TIMESTAMP type"). Bind it as a 'YYYY-MM-DD HH:MM:SS.mmm' UTC string instead.
function tsStr(v) {
  const d = v ? new Date(v) : new Date();
  if (isNaN(d.getTime())) return null;
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' +
         p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) + '.' + p(d.getUTCMilliseconds(), 3);
}
function int(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

const COLS = [
  'REVIEWED_AT', 'PROJECT', 'TECHNOLOGIES', 'TOTAL_FINDINGS', 'HIGH', 'MEDIUM',
  'LOW', 'BLOCKS_TRANSPORT', 'SUGGESTED_APPROACH', 'BRAIN_USED', 'CACHED',
  'SOURCE_HASH', 'REVIEWER',
];

// Insert one audit row. Returns a Promise that always resolves (never rejects):
// { ok: true } on success, { ok: false, skipped|error } otherwise.
function logReview(rec) {
  return new Promise((resolve) => {
    const creds = loadCreds();
    if (!hdb || !creds) { resolve({ ok: false, skipped: 'hana-not-configured' }); return; }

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
    // Guard against a hung connection holding the response path.
    const timer = setTimeout(() => done({ ok: false, error: 'timeout' }), Number(process.env.HANA_TIMEOUT_MS || 8000));

    client.on('error', (e) => { clearTimeout(timer); done({ ok: false, error: 'client ' + e.message }); });

    client.connect((err) => {
      if (err) { clearTimeout(timer); done({ ok: false, error: 'connect ' + err.message }); return; }

      const table = creds.schema ? `"${creds.schema}"."REVIEW_AUDIT"` : '"REVIEW_AUDIT"';
      const sql = `INSERT INTO ${table} (${COLS.map(c => `"${c}"`).join(',')}) ` +
                  `VALUES (${COLS.map(() => '?').join(',')})`;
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

module.exports = { isEnabled, logReview };
