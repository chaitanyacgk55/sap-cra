// scripts/brain-prepass.js
// Deterministic "grounding" pre-pass that runs BEFORE the AI Core review call.
//
// Instead of a model-driven tool loop, the server itself calls the s4pc governance
// brain for the two highest-value, easiest-to-trigger checks, then injects the
// results into the review prompt as authoritative facts:
//
//   1. abap_cloud_lint         — lint every ABAP source file (no extraction needed).
//   2. check_object_release_state — verify each SAP object the ABAP/CDS code
//                                   references is released / clean-core.
//
// Plus an optional enrichment used by the Functional Design analysis:
//   extensibility_advisor + search_scope_items + find_similar_delivery.
//
// Everything here is best-effort: if the brain is disabled or any call fails, we
// return an empty block and the review proceeds exactly as before.

const brain = require('./brain-client');

// ─── Tunables (bounded so a review never hangs or floods the brain) ──────────
const MAX_ABAP_FILES = 15;        // lint at most this many ABAP files
const MAX_CODE_CHARS = 20000;     // truncate each snippet before linting
const MAX_OBJECTS = 40;           // verify at most this many distinct SAP objects
const MAX_API_REFS = 15;          // verify at most this many SAP OData API references (UI5/CAP)
const MAX_LINT_SUMMARY = 1500;    // clip each lint result in the prompt
const MAX_VERDICT_SUMMARY = 400;  // clip each release-state verdict in the prompt

// File extensions that indicate ABAP / RAP / ABAP-Cloud source.
const ABAP_EXT = /\.(abap|asddls|ddls|asbdef|bdef|asrvd|srvd|asrvb|srvb|acds|dtel|doma|tabl)(\.(abap|asddls|asbdef|asrvd|asrvb))?$/i;

// SQL/CDS/ABAP keywords that must never be treated as object names.
const KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'INNER', 'LEFT', 'RIGHT', 'OUTER', 'JOIN', 'ON', 'AS',
  'AND', 'OR', 'NOT', 'IN', 'INTO', 'TABLE', 'KEY', 'FIELDS', 'DATA', 'TYPE', 'REF',
  'TO', 'OF', 'WITH', 'FOR', 'ALL', 'ENTITIES', 'ENTITY', 'VIEW', 'DEFINE', 'ROOT',
  'ASSOCIATION', 'COMPOSITION', 'PARENT', 'REDIRECTED', 'PROJECTION', 'EXTEND',
  'FUNCTION', 'METHOD', 'CLASS', 'INTERFACE', 'PUBLIC', 'PROTECTED', 'PRIVATE',
  'IMPORTING', 'EXPORTING', 'CHANGING', 'RETURNING', 'VALUE', 'RESULT', 'BEGIN', 'END',
]);

function isAbapFile(f) {
  if (ABAP_EXT.test(f.relativePath)) return true;
  // Content fallback: ABAP-ish source without a telltale extension.
  const head = (f.content || '').slice(0, 2000);
  return /\b(CLASS\s+\w+\s+DEFINITION|DEFINE\s+VIEW\s+ENTITY|METHOD\s+\w+|FUNCTION\s+\w+|REPORT\s+\w+)\b/i.test(head)
    && /\b(ENDCLASS|ENDMETHOD|ENDFUNCTION|SELECT\b|DATA\b)\b/i.test(head);
}

// Extract candidate SAP-standard object names (CDS views, tables, FMs, classes,
// interfaces) that are worth a release-state check. Custom Z*/Y* objects are the
// caller's own and are excluded — clean-core cares whether the *SAP* objects the
// code consumes are released.
function extractSapObjects(code) {
  const names = new Set();
  const consider = (raw) => {
    if (!raw) return;
    const n = raw.toUpperCase().replace(/[^\w/]/g, '');
    if (!n || n.length < 3) return;
    if (KEYWORDS.has(n)) return;
    if (/^[ZY]/.test(n) || /^\/\w+\//.test(raw) === false && /^[ZY]_/.test(n)) return; // skip custom
    if (/^[ZY]/.test(n)) return;                              // Z*/Y* custom — skip
    if (/^SY$/.test(n) || n.startsWith('SY-')) return;        // system fields handled elsewhere
    // Keep things that look like SAP objects: an underscore-bearing name (I_SalesOrder,
    // CL_ABAP_*, API_*) or an all-caps table-like token (VBAK, MARA).
    if (/_/.test(n) || /^[A-Z][A-Z0-9]{2,}$/.test(n)) names.add(n);
  };

  // FROM / JOIN / ASSOCIATION TO targets (CDS + Open SQL)
  const reFrom = /\b(?:from|join|association(?:\s*\[[^\]]*\])?\s+to)\s+([A-Za-z_][\w/]*)/gi;
  // CALL FUNCTION '<name>'
  const reFm = /call\s+function\s+'([^']+)'/gi;
  // Class / interface references
  const reClass = /\b((?:cl|if)_[a-z0-9_]{2,})\b/gi;
  // INHERITING FROM / INTERFACES / TYPE REF TO <obj>
  const reRef = /\b(?:inheriting\s+from|interfaces|type\s+ref\s+to)\s+([A-Za-z_][\w/]*)/gi;

  for (const re of [reFrom, reFm, reClass, reRef]) {
    let m;
    while ((m = re.exec(code)) !== null) consider(m[1]);
  }
  return [...names].slice(0, MAX_OBJECTS);
}

// Extract SAP OData API / service references from UI5 + CAP sources. These are the
// S/4HANA objects those technologies consume (manifest.json dataSources, cds.requires,
// OData service paths, API_* service names) — i.e. the brain-checkable surface for
// UI5/CAP, which have no ABAP to lint or ABAP objects to resolve.
function extractSapApiRefs(files) {
  const names = new Set();
  const add = (raw) => {
    if (!raw) return;
    const n = raw.toUpperCase().replace(/[^\w]/g, '');
    if (n.length < 4) return;
    if (/^[ZY]/.test(n)) return;              // custom service — skip
    names.add(n);
  };
  for (const f of files) {
    const code = f.content || '';
    let m;
    // S/4 OData API service names: API_BUSINESS_PARTNER, API_SALES_ORDER_SRV, ...
    const reApi = /\bAPI_[A-Z0-9_]{2,}\b/g;
    while ((m = reApi.exec(code)) !== null) add(m[0]);
    // OData v2 service path: /sap/opu/odata/sap/<SERVICE>
    const rePath2 = /\/sap\/opu\/odata\/sap\/([A-Za-z0-9_]+)/g;
    while ((m = rePath2.exec(code)) !== null) add(m[1]);
    // OData v4 service path: /sap/opu/odata4/sap/<SERVICE>
    const rePath4 = /\/sap\/opu\/odata4\/sap\/([A-Za-z0-9_]+)/g;
    while ((m = rePath4.exec(code)) !== null) add(m[1]);
  }
  return [...names].slice(0, MAX_API_REFS);
}

function clip(s, n) {
  s = String(s || '').trim();
  return s.length > n ? s.slice(0, n) + ' …[truncated]' : s;
}

// Main entry: given the collected source files, return { block, stats, skipped }.
async function runBrainPrepass(files) {
  if (!brain.isBrainEnabled()) return { block: '', skipped: 'brain-not-configured' };

  const all = files || [];
  const abapFiles = all.filter(isAbapFile);
  const nonAbapFiles = all.filter(f => !isAbapFile(f));

  // SAP OData API/service references from UI5 + CAP sources — the brain-checkable
  // surface for those technologies (they have no ABAP to lint / objects to resolve).
  const apiRefs = extractSapApiRefs(nonAbapFiles);

  if (abapFiles.length === 0 && apiRefs.length === 0) {
    return { block: '', skipped: 'no-sap-objects' };
  }

  // ── 1. Lint each ABAP file (bounded; ABAP-only) ───────────────────────────
  const lintTargets = abapFiles.slice(0, MAX_ABAP_FILES);
  const lintResults = await Promise.allSettled(
    lintTargets.map(async (f) => ({
      path: f.relativePath,
      text: await brain.abapCloudLint(clip(f.content, MAX_CODE_CHARS)),
    }))
  );
  const lints = lintResults
    .filter(r => r.status === 'fulfilled' && r.value.text)
    .map(r => r.value);

  // ── 2. Release state for ABAP objects (CDS views, classes, FMs, tables) ────
  const allObjects = new Set();
  for (const f of abapFiles) {
    for (const o of extractSapObjects(f.content)) {
      allObjects.add(o);
      if (allObjects.size >= MAX_OBJECTS) break;
    }
    if (allObjects.size >= MAX_OBJECTS) break;
  }
  const objList = [...allObjects];
  const relResults = await Promise.allSettled(
    objList.map(async (name) => ({ name, text: await brain.checkObjectReleaseState(name) }))
  );
  const releases = relResults
    .filter(r => r.status === 'fulfilled' && r.value.text)
    .map(r => r.value);

  // ── 3. API availability for UI5/CAP references (released-API catalog) ──────
  const apiResults = await Promise.allSettled(
    apiRefs.map(async (name) => ({ name, text: await brain.searchReleasedApis(name) }))
  );
  const apis = apiResults
    .filter(r => r.status === 'fulfilled' && r.value.text)
    .map(r => r.value);

  if (lints.length === 0 && releases.length === 0 && apis.length === 0) {
    return { block: '', skipped: 'brain-returned-nothing' };
  }

  // ── 4. Build the facts block for the prompt ───────────────────────────────
  let block =
    '\n===== VERIFIED SAP CLEAN-CORE FACTS (AUTHORITATIVE — from the s4pc governance brain) =====\n' +
    'These results come from the organization\'s S/4HANA Public Cloud clean-core governance service.\n' +
    'Treat them as CONFIRMED ground truth that OVERRIDES your own guesses:\n' +
    '  - If an object release-state verdict is NOT_VERIFIED / NOT released / retired / deprecated,\n' +
    '    raise a High finding for that object with "verdict": "CONFIRMED" (add "blocksTransport": true\n' +
    '    for a private table or unreleased object used in production logic).\n' +
    '  - If a verdict says the object IS released, do NOT raise an "unverified object" finding for it.\n' +
    '  - For a SAP API/OData service under "SAP API availability": if the catalog shows it deprecated\n' +
    '    or not found/unreleased, raise a High "deprecated-api" finding with "verdict": "CONFIRMED";\n' +
    '    if it is released/current, do NOT flag it as deprecated.\n' +
    '  - Fold the ABAP Cloud lint results into your findings; do not invent lint results beyond these.\n';

  if (releases.length) {
    block += '\n## Object release states\n';
    for (const r of releases) block += `- ${r.name}: ${clip(r.text, MAX_VERDICT_SUMMARY)}\n`;
  }
  if (apis.length) {
    block += '\n## SAP API availability (released-API catalog)\n';
    for (const a of apis) block += `### ${a.name}\n${clip(a.text, MAX_VERDICT_SUMMARY)}\n\n`;
  }
  if (lints.length) {
    block += '\n## ABAP Cloud lint results\n';
    for (const l of lints) block += `### File: ${l.path}\n${clip(l.text, MAX_LINT_SUMMARY)}\n\n`;
  }
  block += '===== END VERIFIED SAP CLEAN-CORE FACTS =====\n';

  const stats = `lint=${lints.length}/${lintTargets.length} files, objects=${releases.length}/${objList.length}, apis=${apis.length}/${apiRefs.length}`;
  return { block, stats };
}

// Optional enrichment for the Functional Design (FD) analysis path. Returns a text
// block to splice into the FD prompt, or '' if unavailable.
async function runFdBrainEnrichment(fdText) {
  if (!brain.isBrainEnabled() || !fdText || !fdText.trim()) return '';
  const requirement = clip(fdText, 6000);

  const [advisor, scope, similar] = await Promise.allSettled([
    brain.extensibilityAdvisor(requirement),
    brain.searchScopeItems(clip(fdText.split(/\s+/).slice(0, 20).join(' '), 300)),
    brain.findSimilarDelivery(requirement),
  ]);

  const pick = (r) => (r.status === 'fulfilled' && r.value ? r.value : '');
  const adv = pick(advisor), sc = pick(scope), sim = pick(similar);
  if (!adv && !sc && !sim) return '';

  let block =
    '\n===== GOVERNANCE BRAIN CONTEXT (AUTHORITATIVE — from the s4pc clean-core brain) =====\n' +
    'Use this to ground the approach evaluation in released objects and prior delivery experience.\n';
  if (adv) block += `\n## Extensibility advisor\n${clip(adv, 2500)}\n`;
  if (sc)  block += `\n## Matching SAP scope items\n${clip(sc, 1500)}\n`;
  if (sim) block += `\n## Similar prior deliveries\n${clip(sim, 1500)}\n`;
  block += '===== END GOVERNANCE BRAIN CONTEXT =====\n\n';
  return block;
}

module.exports = { runBrainPrepass, runFdBrainEnrichment, isAbapFile, extractSapObjects, extractSapApiRefs };
