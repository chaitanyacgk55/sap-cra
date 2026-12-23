// Local HTTP server for the SAP Code Reviewer UI.
// Serves editer.html and exposes:
//   POST /api/review   { project }  -> calls SAP AI Core (Gen AI Hub) to review
//                                      the uploaded source, then generates Excel/PDF
//   GET  /api/status?project=...    -> checks whether a findings JSON / xlsx exists
//   GET  /reports/<file>            -> downloads generated report files
//
// Run:  node scripts/server.js   (or npm run serve)
//
// ──────────────────────────────────────────────────────────────────────────
//  REFACTOR NOTE: this file previously spawned the Claude Code CLI
//  (@anthropic-ai/claude-code) as a child process for both the code
//  review AND the Functional Design analysis. Both calls now go through
//  SAP Generative AI Hub via aicore-client.js — no more subprocess, no
//  more --dangerously-skip-permissions, no more polling for a JSON file
//  on disk. Agent instructions still live in .claude/agents/*.md; we
//  just read them and pass them as the `system` prompt.
// ──────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { invokeClaude } = require('./aicore-client');
const brain = require('./brain-client');
const { runBrainPrepass, runFdBrainEnrichment } = require('./brain-prepass');
const malware = require('./malware-client');
const hanaLogger = require('./hana-logger');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { URL } = require('url');

let ExcelJS = null;
try { ExcelJS = require('exceljs'); } catch { /* only needed when a client uploads .xlsx suggestions */ }

// Folder (inside uploads/<project>/) that stores client-supplied review
// suggestions. Prefixed with a dot so it is naturally skipped by the
// SAP source scanner yet still part of the hashed upload (so cache
// invalidates when the suggestions change).
const CLIENT_SUGGESTIONS_DIR = '.client-suggestions';
const FUNCTIONAL_DESIGN_DIR = '.functional-design';

// Minimal .docx text extractor using Node's built-in zlib. A .docx is a
// ZIP whose main payload is word/document.xml.
const zlib = require('zlib');
function extractDocxText(buf) {
  const EOCD_SIG = 0x06054b50;
  const CDFH_SIG = 0x02014b50;
  const LFH_SIG  = 0x04034b50;
  let eocd = -1;
  const maxBack = Math.min(buf.length, 66000);
  for (let i = buf.length - 22; i >= buf.length - maxBack; i--) {
    if (i < 0) break;
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a ZIP / .docx — EOCD not found');
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const cdSize   = buf.readUInt32LE(eocd + 12);
  const cdEnd    = cdOffset + cdSize;
  let p = cdOffset;
  let docEntry = null;
  while (p + 46 <= cdEnd) {
    if (buf.readUInt32LE(p) !== CDFH_SIG) break;
    const compMethod = buf.readUInt16LE(p + 10);
    const compSize   = buf.readUInt32LE(p + 20);
    const nameLen    = buf.readUInt16LE(p + 28);
    const extraLen   = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localHdr   = buf.readUInt32LE(p + 42);
    const name       = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    if (name === 'word/document.xml') {
      docEntry = { compMethod, compSize, localHdr };
      break;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  if (!docEntry) throw new Error('word/document.xml not found inside .docx');
  if (buf.readUInt32LE(docEntry.localHdr) !== LFH_SIG) throw new Error('malformed .docx (bad local header)');
  const lhNameLen  = buf.readUInt16LE(docEntry.localHdr + 26);
  const lhExtraLen = buf.readUInt16LE(docEntry.localHdr + 28);
  const dataStart  = docEntry.localHdr + 30 + lhNameLen + lhExtraLen;
  const payload    = buf.slice(dataStart, dataStart + docEntry.compSize);
  const xmlBuf = docEntry.compMethod === 0
    ? payload
    : zlib.inflateRawSync(payload);
  const xml = xmlBuf.toString('utf8');
  const normalized = xml
    .replace(/<w:p[\s>][^>]*>/g, '\n')
    .replace(/<w:br\s*\/?>/g, '\n')
    .replace(/<w:tab\s*\/?>/g, '\t')
    .replace(/<[^>]+>/g, '');
  return normalized
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractDocText(buf) {
  const u16 = [];
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const code = buf.readUInt16LE(i);
    if (code === 0x09 || code === 0x0A || code === 0x0D || (code >= 0x20 && code <= 0x7E)) {
      u16.push(String.fromCharCode(code));
    } else if (u16.length && u16[u16.length - 1] !== '\n') {
      u16.push('\n');
    }
  }
  const text = u16.join('').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > 200) return text;
  return buf.toString('latin1').replace(/[^\x09\x0A\x0D\x20-\x7E]+/g, ' ').trim();
}

// ─── FD approach-analysis — VERBATIM port of the Accenture artifact ───────────
const FD_ART_TAXONOMY = `S/4HANA PUBLIC CLOUD EXTENSIBILITY MODEL — there are exactly THREE extensibility types. Classify every requirement precisely into one (or a justified combination):
1. KEY USER EXTENSIBILITY (in-app, low-code / no-code via web-based Key User tools — no ABAP): custom fields, custom CDS views (Key User), custom business objects, custom logic through PRE-DELIVERED BAdIs / enhancement spots, UI adaptation (Adapt UI), flexible workflow, custom forms & email templates, situation handling, custom analytical queries.
2. DEVELOPER EXTENSIBILITY (in-app, pro-code — ABAP Cloud / RAP in the embedded S/4HANA Cloud ABAP Environment "Embedded Steampunk", via ADT/Eclipse): RAP behavior definitions & business objects on released CDS, released APIs and released extension points only. No classic ABAP, no BAPIs, no custom BAdI creation.
3. SIDE-BY-SIDE EXTENSIBILITY (decoupled apps/services on SAP BTP, integrated ONLY via released remote APIs from SAP Business Accelerator Hub and business events): built with the BTP services listed below.`;

const FD_ART_BTP_SERVICES = `SAP BTP SERVICES FOR PUBLIC-CLOUD SIDE-BY-SIDE (use ONLY services available for S/4HANA Public Cloud per the SAP Discovery Center; name each exactly, do not invent services):
- Pro-code app dev: SAP Build Code, SAP Cloud Application Programming Model (CAP / CAPM), SAP Business Application Studio (BAS), SAPUI5 / SAP Fiori elements, SAP BTP ABAP Environment (Steampunk)
- Low-code / no-code: SAP Build Apps, SAP Build Process Automation (SBPA), SAP Build Work Zone (standard / advanced)
- Integration & events: SAP Integration Suite (Cloud Integration / iFlows, API Management), SAP Event Mesh / SAP Integration Suite advanced event mesh
- Data & analytics: SAP HANA Cloud, SAP Datasphere, SAP Analytics Cloud
- Content & documents: SAP Document Management Service (DMS), SAP Forms Service by Adobe
- AI: SAP AI Core, SAP AI Launchpad, Generative AI Hub, Joule / Joule Studio
- Mobile: SAP Mobile Services (MDK)
- Foundation (required by BTP apps): SAP Authorization & Trust Management (XSUAA) / SAP Cloud Identity Services (IAS / IPS), Destination service, Connectivity service, and a runtime (Cloud Foundry or Kyma)
S/4HANA data is reachable from BTP ONLY through released remote OData/SOAP APIs (SAP Business Accelerator Hub) and business events — never direct DB access or unreleased interfaces.`;

const FD_ART_REFS = `AUTHORITATIVE SOURCES (verify every object/API/service against these — do not invent identifiers):
- S/4HANA Public Cloud released APIs, CDS views, events, extension points: SAP Business Accelerator Hub → https://hub.sap.com/products/SAPS4HANACloud/overview
- SAP BTP services (availability, plans, APIs): SAP Business Accelerator Hub → https://hub.sap.com/products/SAPCloudPlatform/overview
- BTP service catalogue, missions & SAP AI services: SAP Discovery Center → https://discovery-center.cloud.sap/
When you name an API, CDS view, event, BAdI, or BTP service, state that it must be confirmed on the relevant hub above and give its expected hub path. If you are not certain an identifier exists, say so explicitly rather than guessing.`;

const FD_ART_AI_FIRST = `STANDARD-FIRST & AI-FIRST EVALUATION (MANDATORY — do this BEFORE proposing any custom development):
Step 1 — Standard capability: check whether standard SAP configuration / a delivered app or best-practice scope item already meets the requirement. If yes, prefer it.
Step 2 — Standard SAP AI: check whether a delivered SAP AI capability already covers the need before building anything custom. Consider, and name explicitly when relevant:
  - Joule (copilot: informational, navigational, transactional/actionable scenarios; Joule Base is included at no extra cost) and Joule Agents (e.g. Project Setup Agent, Tender Analysis Agent) built/extended via Joule Studio in SAP Build
  - Embedded AI in SAP S/4HANA Public Cloud (Base vs Premium AI): e.g. SAP Document AI (document information extraction — quality certificates, invoices, sales-order creation from unstructured docs), AI-assisted account/GL & costing-variant explanations, cash application / payment-exception assistance, situation handling, predictive analytics, AI-driven international trade classification, smart summarization on Fiori elements
  - SAP AI Foundation on BTP for building custom AI only where standard does not fit: SAP AI Core, SAP AI Launchpad, Generative AI Hub, Document Information Extraction service — note these consume SAP AI Units
Step 3 — Only if standard config and standard SAP AI do NOT meet the requirement, proceed to Key User / Developer / Side-by-Side custom development, and state clearly why the standard/AI options were insufficient.
Verify AI feature availability and cost tier (Base vs Premium / AI Units) on the SAP Discovery Center (https://discovery-center.cloud.sap/) and SAP Business Accelerator Hub. Never assume an AI feature exists — confirm it.`;

const FD_ART_UI_HOSTING = `UI PLACEMENT & APPROACH-CONSISTENCY RULES (critical — never contradict yourself):
- SAP Fiori Elements apps (annotation-driven: List Report, Object Page, Analytical List Page, Overview Page) generated on a released or custom RAP OData service run IN-APP and are part of DEVELOPER EXTENSIBILITY — they do NOT require SAP BTP. A standard list→detail (two-screen) flow, table actions, and a confirmation/action dialog (e.g. Calculate / Save) that ARE achievable through Fiori Elements annotations + RAP actions stay PURE Developer Extensibility. Do not label these as a limitation and do not push them to BTP.
- The BTP (side-by-side) layer is required — making the answer a MIXED "Developer + BTP" (id "inapp_btp") or "Side-by-Side" recommendation — only when the UI/app genuinely cannot be delivered by Fiori Elements on RAP, e.g.: freestyle SAPUI5 with bespoke controls or non-standard multi-step UX beyond FE annotations, custom UI hosting on SAP Build Work Zone, CAP services, Integration Suite / Event Mesh, cross-system or non-SAP orchestration, or any artifact deployed on BTP.
- SELF-CONSISTENCY (mandatory): the recommended approach MUST match the artifacts you list. If ANY tool or limitation you list for the recommended approach implies a BTP-hosted artifact (freestyle SAPUI5 on BTP, CAP, SAP Build, Integration Suite, Event Mesh, BAS-deployed UI, etc.), you MUST recommend the corresponding MIXED approach ("inapp_btp") or "sidebyside" — NEVER a pure in-app approach (customisation / keyuser / developer). It is a contradiction to describe a BTP artifact as a "limitation" of a pure approach and still recommend that pure approach.
- Conversely, if Fiori Elements on RAP fully covers the UI, do NOT invent a BTP need — keep it pure Developer Extensibility and state explicitly that no BTP layer is required and why.`;

const FD_ART_UI_TRADEOFF = `UI EFFORT vs COST TRADE-OFF (weigh this in EVERY UI-bearing recommendation — do not decide on "can it be built in-app?" alone):
- First classify the UI nature: (a) display/reporting, (b) standard transactional (create/edit forms, list→detail, simple actions), or (c) dynamic/interactive (conditional rendering, bespoke controls, wizards, live recalculation, drag/drop, heavy client-side logic).
- Fiori Elements on RAP (in-app / Developer Extensibility): NO incremental runtime or licensing cost — it runs inside the S/4HANA Cloud you already own — BUT development effort and complexity rise sharply for non-standard or dynamic UI: annotation limits, verbose RAP/behavior code, and disproportionate effort for small bespoke interactions (even a single custom button/action can require substantial code). Strong fit for (a) and (b).
- Freestyle SAPUI5 / apps on SAP BTP (Side-by-Side): far more flexible and usually faster to build for dynamic/interactive UX and custom controls, BUT carries a real COMMERCIAL COST — BTP runtime (Cloud Foundry / Kyma), service plans, HTML5 app hosting / SAP Build Work Zone, plus any SAP AI Units — and its own lifecycle / DevOps overhead. Often the pragmatic fit for (c).
- DECISION RULE: balance (1) UI complexity & feasibility and the RAP build effort it implies against (2) the BTP commercial cost. If FE-on-RAP fits with reasonable effort, prefer it and note the zero incremental runtime cost. If the UI is dynamic/complex enough that RAP effort becomes disproportionate or infeasible, recommend Developer + BTP and STATE the trade-off explicitly: BTP cost is accepted to gain feasibility / better UX / lower build effort. Always make the cost-vs-effort reasoning visible in the recommendation.`;

function buildFdAnalysisPrompt(fdText, brainContext = '') {
  return `You are an SAP S/4HANA Public Cloud Solution Architect. Analyze the provided Functional Design and evaluate exactly 6 approaches.

CRITICAL S/4HANA PUBLIC CLOUD RULES (apply to ALL approaches):
- NO BAPIs — they do not exist in S/4HANA Public Cloud
- NO custom BAdI creation — ONLY pre-delivered BAdIs from Business Accelerator Hub can be used
- CDS Views: ONLY released CDS views (C1 contract) from Business Accelerator Hub
- APIs: ONLY released APIs via Communication Scenarios from Business Accelerator Hub
- ABAP Cloud (Tier 1 released objects) only — no classic ABAP
- Business Accelerator Hub is the single source of truth

${FD_ART_TAXONOMY}

${FD_ART_BTP_SERVICES}

${FD_ART_AI_FIRST}

${FD_ART_REFS}

${FD_ART_UI_HOSTING}

${FD_ART_UI_TRADEOFF}
${brainContext}
Map the 6 approaches to this model: "keyuser" = Key User Extensibility; "developer" = Developer Extensibility (RAP); "sidebyside" = Side-by-Side on BTP (populate "tools" ONLY from the BTP services list above); "customisation" = standard config only; the two mixed approaches combine the pillars. For any approach that uses BTP, its "tools" must be exact service names from the list above.
Additionally, in "recommendation_reason" you MUST state the result of the Standard-First & AI-First evaluation: whether a standard SAP capability or a standard SAP AI service (name it) could meet the requirement, and if so why it is preferred over custom development — or why custom development is nonetheless required.

For the two mixed approaches, include a "layer_split" object that clearly states what each layer handles and why both are needed.
For a mixed recommendation, explain what drives each layer.
For a pure recommendation, explain why mixed would be over-engineering.

FUNCTIONAL DESIGN:
${fdText}

RESPOND WITH ONLY VALID JSON — a single complete object, no markdown, no backticks, no preamble. Keep it COMPACT to avoid truncation: each of benefits/limitations/tools = max 3 short items; each summary = max 2 sentences; do not pad. Ensure the JSON is fully closed.
{
  "approaches": [
    { "id": "customisation",  "name": "Customisation (Standard Configuration)",       "feasibility_score": 6, "effort": "Low",    "risk": "Low",    "can_fully_meet": false, "benefits": ["..."], "limitations": ["..."], "tools": ["..."], "summary": "2-3 sentences" },
    { "id": "keyuser",        "name": "Key User Extensibility",                       "feasibility_score": 6, "effort": "Medium", "risk": "Low",    "can_fully_meet": false, "benefits": ["..."], "limitations": ["..."], "tools": ["..."], "summary": "..." },
    { "id": "developer",      "name": "Developer Extensibility (ABAP Cloud / RAP)",   "feasibility_score": 8, "effort": "High",   "risk": "Medium", "can_fully_meet": true,  "benefits": ["..."], "limitations": ["..."], "tools": ["..."], "summary": "..." },
    { "id": "sidebyside",     "name": "Side-by-Side Extensibility (SAP BTP)",         "feasibility_score": 7, "effort": "High",   "risk": "High",   "can_fully_meet": true,  "benefits": ["..."], "limitations": ["..."], "tools": ["..."], "summary": "..." },
    { "id": "inapp_btp",      "name": "In-App + BTP Mixed",                           "feasibility_score": 9, "effort": "High",   "risk": "Medium", "can_fully_meet": true,  "benefits": ["..."], "limitations": ["..."], "tools": ["..."], "summary": "...", "layer_split": { "layer1_label": "S/4HANA In-App (RAP / ABAP Cloud)", "layer1_handles": ["business logic","CDS data model","OData service exposure"], "layer2_label": "SAP BTP (CAP / Integration Suite)", "layer2_handles": ["complex UI","cross-system orchestration","non-SAP integration"], "why_both_needed": "RAP handles core S/4 logic efficiently; BTP is required because..." } },
    { "id": "keyuser_inapp",  "name": "Key User + In-App Mixed",                      "feasibility_score": 8, "effort": "Medium", "risk": "Low",    "can_fully_meet": true,  "benefits": ["..."], "limitations": ["..."], "tools": ["..."], "summary": "...", "layer_split": { "layer1_label": "Key User Layer (Fiori-based, no ABAP)", "layer1_handles": ["custom fields","simple validations via BAdI","screen adaptations"], "layer2_label": "In-App RAP Layer (ABAP Cloud)", "layer2_handles": ["complex business logic","custom entities","advanced validations"], "why_both_needed": "Key User covers configuration-level needs without dev effort; RAP is needed only where..." } }
  ],
  "recommended": "developer",
  "recommendation_reason": "3-4 sentence justification. If mixed recommended, explain what drives each layer. If pure, explain why mixed would be over-engineering.",
  "ai_evaluation": { "standard_capability": "Does standard SAP config / a delivered app already cover this? yes/no + which.", "standard_ai": "Name any delivered SAP AI capability that could meet the need (Joule / Joule Agent, SAP Document AI, embedded AI feature, etc.), or 'none applicable'.", "recommendation": "Use standard SAP AI | Extend a standard SAP AI feature | Custom build required", "reason": "1-2 sentences on why standard/AI is or is not sufficient." },
  "ui_tradeoff":   { "ui_nature": "display | standard transactional | dynamic/interactive", "rap_effort": "effort & complexity of delivering this UI as Fiori Elements on RAP (note: NO incremental runtime cost).", "btp_cost": "flexibility BTP adds for this UI AND its commercial cost (runtime, service plans, hosting, AI units).", "verdict": "Fiori Elements on RAP (in-app, no runtime cost) | Developer + BTP (accept BTP cost for feasibility/UX)" }
}`;
}

// Extract the first balanced top-level JSON object from arbitrary text.
function extractJsonObject(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else {
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) return text.slice(start, i + 1); }
    }
  }
  return null;
}

// ──────────────────────────────────────────────────────────────────────────
// FD analysis — refactored to use AI Core instead of spawning claude CLI.
// This remains ISOLATED from the code review: a dedicated LLM call whose
// only input is the Functional Design text + the artifact's architectural
// prompt. The detected code technologies cannot bias it.
// ──────────────────────────────────────────────────────────────────────────
async function runFdAnalysis(fdText, project) {
  if (!fdText || !fdText.trim()) return null;

  // Optional: ground the approach evaluation in the governance brain (extensibility
  // advisor + scope items + similar deliveries). Best-effort — '' if unavailable.
  let brainContext = '';
  try {
    brainContext = await runFdBrainEnrichment(fdText);
    if (brainContext) console.log(`[fd-analysis][brain] enrichment injected (${brainContext.length} chars)`);
  } catch (e) {
    console.warn(`[fd-analysis][brain] enrichment failed (continuing): ${e.message}`);
  }

  const prompt = buildFdAnalysisPrompt(fdText, brainContext);
  console.log(`[fd-analysis] calling AI Core for project="${project}" (isolated from code review)`);

  let responseText;
  try {
    const _r = await invokeClaude({
      system: 'You are an SAP S/4HANA Public Cloud Solution Architect. Respond with valid JSON only — a single complete object, no markdown, no backticks, no preamble.',
      userMessage: prompt,
      maxTokens: 8000,
    });
    responseText = _r.text;   // invokeClaude now returns { text, usage, model }
  } catch (err) {
    console.warn(`[fd-analysis] AI Core call failed: ${err.message}`);
    return null;
  }

  const stripped = responseText.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  const jsonText = extractJsonObject(stripped);
  if (!jsonText) {
    console.warn(`[fd-analysis] could not locate a JSON object in response`);
    return null;
  }

  let parsed;
  try { parsed = JSON.parse(jsonText); }
  catch (_e1) {
    try { parsed = JSON.parse(jsonText.replace(/,\s*([}\]])/g, '$1')); }
    catch (e2) {
      console.warn(`[fd-analysis] JSON.parse failed: ${e2.message}`);
      return null;
    }
  }

  if (!parsed || typeof parsed.recommended !== 'string' || !parsed.recommended.trim()) {
    console.warn(`[fd-analysis] parsed JSON missing "recommended" field`);
    return null;
  }
  console.log(`[fd-analysis] success — recommended="${parsed.recommended}"`);
  return parsed;
}

// Read every .doc / .docx file under uploads/<project>/.functional-design/
// and return a single plain-text block for the agent prompt.
async function loadFunctionalDesign(uploadDir) {
  const dir = path.join(uploadDir, FUNCTIONAL_DESIGN_DIR);
  if (!fs.existsSync(dir)) return '';
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
  const chunks = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const ext = path.extname(e.name).toLowerCase();
    if (ext !== '.doc' && ext !== '.docx') continue;
    const full = path.join(dir, e.name);
    try {
      const buf = fs.readFileSync(full);
      const text = ext === '.docx' ? extractDocxText(buf) : extractDocText(buf);
      const clipped = text.slice(0, 100000);
      chunks.push(`----- FILE: ${e.name} -----\n${clipped}`);
    } catch (err) {
      chunks.push(`----- FILE: ${e.name} (parse error: ${err.message}) -----`);
    }
  }
  return chunks.join('\n\n');
}

// Read all files under uploads/<project>/.client-suggestions/
async function loadClientSuggestions(uploadDir) {
  const dir = path.join(uploadDir, CLIENT_SUGGESTIONS_DIR);
  if (!fs.existsSync(dir)) return '';
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
  const chunks = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const ext = path.extname(e.name).toLowerCase();
    if (ext !== '.txt' && ext !== '.xlsx') continue;
    const full = path.join(dir, e.name);
    try {
      if (ext === '.txt') {
        chunks.push(`----- FILE: ${e.name} -----\n` + fs.readFileSync(full, 'utf8').trim());
      } else if (ext === '.xlsx') {
        if (!ExcelJS) {
          chunks.push(`----- FILE: ${e.name} (xlsx reader unavailable — run \`npm install\`) -----`);
          continue;
        }
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.readFile(full);
        const sheetTexts = [];
        wb.eachSheet(sheet => {
          const lines = [`## Sheet: ${sheet.name}`];
          sheet.eachRow({ includeEmpty: false }, row => {
            const cells = [];
            row.eachCell({ includeEmpty: false }, c => {
              const v = c.value;
              if (v == null) cells.push('');
              else if (typeof v === 'object' && v.richText) cells.push(v.richText.map(r => r.text).join(''));
              else if (typeof v === 'object' && v.text) cells.push(String(v.text));
              else cells.push(String(v));
            });
            lines.push(cells.join(' | '));
          });
          sheetTexts.push(lines.join('\n'));
        });
        chunks.push(`----- FILE: ${e.name} -----\n` + sheetTexts.join('\n\n'));
      }
    } catch (err) {
      chunks.push(`----- FILE: ${e.name} (parse error: ${err.message}) -----`);
    }
  }
  return chunks.join('\n\n');
}

// Content-hash of an upload folder + all agent .md files.
const HASH_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'gen', 'build', 'out', 'coverage', 'reports', '.vscode', '.idea', '.settings']);
const HASH_SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db', '.gitignore', '.gitattributes']);
function hashPath(h, root, rel = '') {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.isDirectory()) {
      if (HASH_SKIP_DIRS.has(e.name)) continue;
      hashPath(h, path.join(root, e.name), rel ? rel + '/' + e.name : e.name);
    } else if (e.isFile()) {
      if (HASH_SKIP_FILES.has(e.name)) continue;
      const full = path.join(root, e.name);
      const relPath = rel ? rel + '/' + e.name : e.name;
      h.update(relPath + '\0');
      try { h.update(fs.readFileSync(full)); } catch {}
      h.update('\0');
    }
  }
}
function hashUploadFolder(dir) {
  const h = crypto.createHash('sha256');
  h.update('SOURCE\0');
  hashPath(h, dir);
  h.update('\0AGENTS\0');
  const agentsDir = path.join(ROOT, '.claude', 'agents');
  if (fs.existsSync(agentsDir)) hashPath(h, agentsDir);
  return h.digest('hex');
}

const ROOT = path.resolve(__dirname, '..');
const PORT = process.env.PORT ? Number(process.env.PORT) : 5757;

// ──────────────────────────────────────────────────────────────────────────
// NEW: source file collector for SDK mode. Claude Code CLI used to walk
// the filesystem itself; now we collect source bytes server-side and inline
// them into the user message. Sidecar folders (.client-suggestions,
// .functional-design) are handled separately above, so skip them here.
// ──────────────────────────────────────────────────────────────────────────
const SOURCE_SKIP_DIRS = new Set([
  ...HASH_SKIP_DIRS,
  CLIENT_SUGGESTIONS_DIR,
  FUNCTIONAL_DESIGN_DIR,
]);
const SOURCE_SKIP_EXT = /\.(png|jpg|jpeg|gif|ico|svg|pdf|zip|exe|dll|lock|map|woff2?|ttf|otf)$/i;
const SOURCE_MAX_FILE_BYTES = 500_000;   // per-file cap; avoids one huge generated file blowing the window

function collectSourceFiles(uploadDir) {
  const out = [];
  function walk(dir, rel = '') {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isDirectory()) {
        if (SOURCE_SKIP_DIRS.has(e.name)) continue;
        walk(path.join(dir, e.name), rel ? rel + '/' + e.name : e.name);
      } else if (e.isFile()) {
        if (HASH_SKIP_FILES.has(e.name)) continue;
        if (SOURCE_SKIP_EXT.test(e.name)) continue;
        const full = path.join(dir, e.name);
        const relPath = rel ? rel + '/' + e.name : e.name;
        try {
          const buf = fs.readFileSync(full);
          if (buf.length > SOURCE_MAX_FILE_BYTES) {
            console.warn(`[review] skipping oversized file ${relPath} (${buf.length} bytes)`);
            continue;
          }
          const content = buf.toString('utf8');
          // Skip files that look binary after decode (replacement chars ≥ 2%)
          const replRatio = (content.match(/\uFFFD/g) || []).length / Math.max(content.length, 1);
          if (replRatio > 0.02) continue;
          out.push({ relativePath: relPath, content });
        } catch { /* unreadable */ }
      }
    }
  }
  walk(uploadDir);
  return out;
}

// Load the sap-code-reviewer agent body (stripping YAML frontmatter).
function loadAgentInstructions() {
  const p = path.join(ROOT, '.claude/agents/sap-code-reviewer.md');
  if (!fs.existsSync(p)) return null;
  const raw = fs.readFileSync(p, 'utf8');
  return raw.replace(/^---[\s\S]*?---\s*/, '').trim();
}

// Load the findings schema sample so Claude knows the exact JSON shape
// expected. Previously the CLI could read samples/example-findings.json
// from disk itself; via SDK we inline it.
function loadFindingsSchemaSample() {
  const p = path.join(ROOT, 'samples', 'example-findings.json');
  if (!fs.existsSync(p)) return null;
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pdf':  'application/pdf',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
};

function sanitizeProject(name) {
  return String(name || '').trim().replace(/\s+/g, '-').replace(/[^a-zA-Z0-9._-]/g, '');
}

// Identify the logged-in reviewer for audit logging. The approuter forwards the
// XSUAA token (forwardAuthToken), so decode the JWT payload for the user; fall
// back to a forwarded-user header if one is present. Best-effort — null if absent
// or unparseable. No signature check needed: auth already happened at the approuter.
function extractReviewer(req) {
  const hdr = req.headers['x-forwarded-user'] || req.headers['x-cf-username'];
  if (hdr) return String(hdr).slice(0, 256);
  const auth = req.headers['authorization'] || req.headers['Authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (!m) return null;
  const parts = m[1].split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const who = payload.email || payload.user_name || payload.given_name || payload.sub || null;
    return who ? String(who).slice(0, 256) : null;
  } catch { return null; }
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function serveStatic(req, res, relPath) {
  const abs = path.join(ROOT, relPath);
  if (!abs.startsWith(ROOT)) { res.writeHead(403).end('forbidden'); return; }
  fs.stat(abs, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404).end('not found'); return; }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(abs).pipe(res);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// Still used to invoke export-excel.js / export-pdf.js as child processes.
function runProcess(cmd, args, opts = {}) {
  const timeoutMs = opts.timeoutMs || 0;
  const useShell = opts.shell === true;
  const spawnArgs = (useShell && Array.isArray(args) && args.length === 0) ? undefined : args;
  return new Promise((resolve) => {
    const child = spawn(cmd, spawnArgs, { cwd: ROOT, shell: useShell, windowsHide: true, ...opts });
    let stdout = '', stderr = '', timedOut = false;
    if (child.stdout) child.stdout.on('data', d => { stdout += d.toString(); process.stdout.write(d); });
    if (child.stderr) child.stderr.on('data', d => { stderr += d.toString(); process.stderr.write(d); });
    child.on('error', err => resolve({ code: -1, stdout, stderr: stderr + '\n' + err.message, timedOut }));
    child.on('close', code => resolve({ code, stdout, stderr, timedOut }));
    if (opts.input && child.stdin) {
      try { child.stdin.write(opts.input); child.stdin.end(); } catch {}
    } else if (child.stdin) {
      try { child.stdin.end(); } catch {}
    }
    if (timeoutMs > 0) {
      setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    }
  });
}

// Buffer the request body, scan it for malware, and only write it to disk if clean.
// Replaces the old "req.pipe(writeStream)" so infected files NEVER touch disk.
//   - malware detected      -> 422, file rejected (not stored)
//   - scan error/unreachable -> fail-closed by default (503, rejected); set
//                               MALWARE_SCAN_REQUIRED=false to fail-open (store + warn)
//   - scanning disabled      -> stored as before (no scanner configured)
function receiveScanAndStore(req, res, target, publicPath) {
  const chunks = [];
  let size = 0;
  let aborted = false;
  const MAX = Number(process.env.UPLOAD_MAX_BYTES || 100 * 1024 * 1024); // 100 MB hard cap
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX) { aborted = true; try { req.destroy(); } catch {} }
    else chunks.push(c);
  });
  req.on('error', () => { aborted = true; });
  req.on('end', async () => {
    if (aborted) return sendJson(res, 413, { ok: false, error: 'file too large' });
    const buf = Buffer.concat(chunks);

    if (malware.isEnabled()) {
      const r = await malware.scanBuffer(buf, path.basename(target));
      if (r.ok && r.malwareDetected) {
        console.warn(`[upload][malware] BLOCKED ${publicPath}: ${r.finding || 'threat detected'}`);
        return sendJson(res, 422, {
          ok: false, malware: true,
          error: `Malware detected (${r.finding || 'threat'}). Upload rejected.`,
        });
      }
      if (!r.ok) {
        const failClosed = process.env.MALWARE_SCAN_REQUIRED !== 'false';
        console.warn(`[upload][malware] scan error for ${publicPath}: ${r.error} (failClosed=${failClosed})`);
        if (failClosed) {
          return sendJson(res, 503, {
            ok: false,
            error: 'Malware scan unavailable — upload rejected (fail-closed): ' + r.error,
          });
        }
        // fail-open: fall through and store, but flag it in the log
        console.warn(`[upload][malware] storing UNSCANNED (fail-open): ${publicPath}`);
      } else {
        console.log(`[upload][malware] clean (${r.scanSize ?? buf.length}B): ${publicPath}`);
      }
    }

    try { fs.writeFileSync(target, buf); }
    catch (e) { return sendJson(res, 500, { ok: false, error: 'write failed: ' + e.message }); }
    sendJson(res, 200, { ok: true, path: publicPath });
  });
}

// PUT /api/upload-suggestions/<project>/<filename>
async function handleUploadSuggestions(req, res, url) {
  const parts = url.pathname.replace(/^\/api\/upload-suggestions\//, '').split('/').filter(Boolean);
  if (parts.length < 2) return sendJson(res, 400, { ok: false, error: 'project and filename required' });
  const project = sanitizeProject(decodeURIComponent(parts[0]));
  if (!project) return sendJson(res, 400, { ok: false, error: 'invalid project name' });
  const filename = decodeURIComponent(parts.slice(1).join('/'));
  if (filename.includes('/') || filename.includes('\\') || filename === '.' || filename === '..') {
    return sendJson(res, 400, { ok: false, error: 'invalid filename' });
  }
  if (!/\.(txt|xlsx)$/i.test(filename)) {
    return sendJson(res, 400, { ok: false, error: 'Only .txt or .xlsx files are accepted for client suggestions' });
  }
  const dir = path.join(ROOT, 'uploads', project, CLIENT_SUGGESTIONS_DIR);
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch (e) { return sendJson(res, 500, { ok: false, error: 'mkdir failed: ' + e.message }); }
  const target = path.join(dir, filename);
  if (!target.startsWith(dir + path.sep)) return sendJson(res, 400, { ok: false, error: 'path escapes directory' });
  return receiveScanAndStore(req, res, target, `uploads/${project}/${CLIENT_SUGGESTIONS_DIR}/${filename}`);
}

// PUT /api/upload-fd/<project>/<filename>
async function handleUploadFd(req, res, url) {
  const parts = url.pathname.replace(/^\/api\/upload-fd\//, '').split('/').filter(Boolean);
  if (parts.length < 2) return sendJson(res, 400, { ok: false, error: 'project and filename required' });
  const project = sanitizeProject(decodeURIComponent(parts[0]));
  if (!project) return sendJson(res, 400, { ok: false, error: 'invalid project name' });
  const filename = decodeURIComponent(parts.slice(1).join('/'));
  if (filename.includes('/') || filename.includes('\\') || filename === '.' || filename === '..') {
    return sendJson(res, 400, { ok: false, error: 'invalid filename' });
  }
  if (!/\.(docx?|DOCX?)$/.test(filename)) {
    return sendJson(res, 400, { ok: false, error: 'Only .doc or .docx files are accepted for the Functional Design' });
  }
  const dir = path.join(ROOT, 'uploads', project, FUNCTIONAL_DESIGN_DIR);
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch (e) { return sendJson(res, 500, { ok: false, error: 'mkdir failed: ' + e.message }); }
  const target = path.join(dir, filename);
  if (!target.startsWith(dir + path.sep)) return sendJson(res, 400, { ok: false, error: 'path escapes directory' });
  return receiveScanAndStore(req, res, target, `uploads/${project}/${FUNCTIONAL_DESIGN_DIR}/${filename}`);
}

async function handleClearFd(req, res, url) {
  const parts = url.pathname.replace(/^\/api\/upload-fd\//, '').split('/').filter(Boolean);
  const project = sanitizeProject(decodeURIComponent(parts[0] || ''));
  if (!project) return sendJson(res, 400, { ok: false, error: 'project required' });
  const dir = path.join(ROOT, 'uploads', project, FUNCTIONAL_DESIGN_DIR);
  try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); }
  catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
  sendJson(res, 200, { ok: true });
}

async function handleClearSuggestions(req, res, url) {
  const parts = url.pathname.replace(/^\/api\/upload-suggestions\//, '').split('/').filter(Boolean);
  const project = sanitizeProject(decodeURIComponent(parts[0] || ''));
  if (!project) return sendJson(res, 400, { ok: false, error: 'project required' });
  const dir = path.join(ROOT, 'uploads', project, CLIENT_SUGGESTIONS_DIR);
  try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); }
  catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
  sendJson(res, 200, { ok: true });
}

// PUT /api/upload/<project>/<relative/path/to/file>
async function handleUpload(req, res, url) {
  const parts = url.pathname.replace(/^\/api\/upload\//, '').split('/').filter(Boolean);
  if (parts.length < 2) return sendJson(res, 400, { ok: false, error: 'path required' });
  const project = sanitizeProject(decodeURIComponent(parts[0]));
  if (!project) return sendJson(res, 400, { ok: false, error: 'invalid project name' });

  const relParts = parts.slice(1).map(p => decodeURIComponent(p));
  for (const p of relParts) {
    if (!p || p === '.' || p === '..' || p.includes('\\') || /^[A-Za-z]:$/.test(p)) {
      return sendJson(res, 400, { ok: false, error: 'invalid file path segment: ' + p });
    }
  }

  const projectDir = path.join(ROOT, 'uploads', project);
  const target = path.join(projectDir, ...relParts);
  if (!target.startsWith(projectDir + path.sep) && target !== projectDir) {
    return sendJson(res, 400, { ok: false, error: 'path escapes project directory' });
  }

  try { fs.mkdirSync(path.dirname(target), { recursive: true }); }
  catch (e) { return sendJson(res, 500, { ok: false, error: 'mkdir failed: ' + e.message }); }

  return receiveScanAndStore(req, res, target, `uploads/${project}/${relParts.join('/')}`);
}

// POST /api/reset
async function handleReset(req, res) {
  let body;
  try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: 'invalid JSON' }); }
  const project = sanitizeProject(body.project);
  if (!project) return sendJson(res, 400, { ok: false, error: 'project required' });
  const uploadsRoot = path.join(ROOT, 'uploads');
  const dir = path.join(uploadsRoot, project);
  const purged = [];
  const PRESERVE = [FUNCTIONAL_DESIGN_DIR, CLIENT_SUGGESTIONS_DIR];
  try {
    if (!fs.existsSync(uploadsRoot)) fs.mkdirSync(uploadsRoot, { recursive: true });
    if (body.purgeSiblings) {
      for (const entry of fs.readdirSync(uploadsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name === project) continue;
        const sib = path.join(uploadsRoot, entry.name);
        try { fs.rmSync(sib, { recursive: true, force: true }); purged.push(entry.name); }
        catch (e) { console.warn(`[reset] failed to remove ${sib}: ${e.message}`); }
      }
    }
    if (fs.existsSync(dir)) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (PRESERVE.includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        try { fs.rmSync(full, { recursive: true, force: true }); }
        catch (e) { console.warn(`[reset] failed to remove ${full}: ${e.message}`); }
      }
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
    sendJson(res, 200, { ok: true, purged, preserved: PRESERVE });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: e.message });
  }
}

// ──────────────────────────────────────────────────────────────────────────
// handleReview — the core refactor.
// OLD: wrote a prompt file, piped it into `claude -p`, polled for the
//      findings JSON that the CLI wrote to disk autonomously.
// NEW: builds a prompt that INLINES the source files (SDK has no file
//      access), calls invokeClaude, parses the returned JSON, writes the
//      findings file ourselves. FD analysis still runs in parallel.
// ──────────────────────────────────────────────────────────────────────────
async function handleReview(req, res) {
  let body;
  try { body = await readBody(req); }
  catch (e) { return sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); }

  const project = sanitizeProject(body.project);
  if (!project) return sendJson(res, 400, { ok: false, error: 'project name required' });

  const clientAliases = typeof body.client === 'string' ? body.client.trim() : '';

  const uploadDir = path.join(ROOT, 'uploads', project);
  if (!fs.existsSync(uploadDir)) {
    return sendJson(res, 404, { ok: false, error: `uploads/${project}/ not found — save the files first` });
  }

  const agentBody = loadAgentInstructions();
  if (!agentBody) {
    return sendJson(res, 500, {
      ok: false,
      error: 'Missing .claude/agents/sap-code-reviewer.md — cannot build review prompt.',
    });
  }

  const schemaSample = loadFindingsSchemaSample();  // may be null; non-fatal

  // Load Functional Design (optional). FD analysis runs as a dedicated,
  // isolated AI Core call in parallel with the code review.
  const functionalDesign = await loadFunctionalDesign(uploadDir);

  // Load client-provided suggestions.
  const clientSuggestions = await loadClientSuggestions(uploadDir);
  const suggestionsBlock = clientSuggestions
    ? `\n\n===== CLIENT SUGGESTIONS =====\n` +
      `The following rules were supplied by the client. Apply them with the\n` +
      `"baseline AS-IS, client-priority annotation" rule:\n` +
      `  1. Run the FULL baseline review first — do NOT drop or alter a baseline\n` +
      `     finding because a client rule mentions the same topic.\n` +
      `  2. For every baseline finding, check if any client rule relates to it\n` +
      `     (same file / API / category / defect class). If YES, DO NOT replace\n` +
      `     the baseline text — keep ALL baseline fields unchanged, just flip\n` +
      `     "source" to "client" and add a new "clientNote" field containing a\n` +
      `     1–2 sentence summary of the exact client instruction that applies.\n` +
      `  3. Also add any additional client-only findings (defects the baseline\n` +
      `     missed) with "source": "client" and a "clientNote".\n` +
      `  4. Pure baseline findings keep "source": "baseline" (or omit it) and\n` +
      `     do NOT get a clientNote.\n` +
      `  5. Invariant: total_with_client >= total_without_client. If your count\n` +
      `     drops below the client-less run, you have misapplied the rule.\n\n` +
      clientSuggestions +
      `\n===== END CLIENT SUGGESTIONS =====\n`
    : '';

  const findingsPath = path.join(ROOT, 'reports', `${project}-findings.json`);

  // Delete stale PDF/XLSX from a prior run BEFORE kicking off the review.
  const stalePdf  = path.join(ROOT, 'reports', `${project}-review.pdf`);
  const staleXlsx = path.join(ROOT, 'reports', `${project}-review.xlsx`);
  for (const p of [stalePdf, staleXlsx]) {
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); console.log(`[review] cleared stale output: ${path.basename(p)}`); }
      catch (e) { console.warn(`[review] could not delete ${p}: ${e.message}`); }
    }
  }

  // Deterministic content-addressed cache.
  const sourceHash = hashUploadFolder(uploadDir);
  const contentCacheDir  = path.join(ROOT, 'reports', '.cache');
  const contentCachePath = path.join(contentCacheDir, `${sourceHash}.json`);

  const cacheIsFresh = (payload) => {
    if (!payload || payload._sourceHash !== sourceHash) return false;
    // Reject entries produced by a different backend (e.g. the old
    // Claude-CLI subprocess path). Only accept cache created by AI Core.
    if (payload._backend !== 'aicore') {
      console.log(`[review] cache REJECTED — entry backend="${payload._backend || 'unknown'}" (expected "aicore")`);
      return false;
    }
    if (functionalDesign && !payload.approachAnalysis) {
      console.log(`[review] cache REJECTED — FD uploaded but cached entry lacks approachAnalysis`);
      return false;
    }
    return true;
  };

  let cacheHit = false;
  if (fs.existsSync(findingsPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(findingsPath, 'utf8'));
      if (cacheIsFresh(prev)) {
        cacheHit = true;
        console.log(`[review] cache HIT (project) project="${project}" hash=${sourceHash.slice(0, 12)}…`);
      }
    } catch {}
  }
  if (!cacheHit && fs.existsSync(contentCachePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(contentCachePath, 'utf8'));
      if (cacheIsFresh(cached)) {
        cached.project = project;
        fs.mkdirSync(path.dirname(findingsPath), { recursive: true });
        fs.writeFileSync(findingsPath, JSON.stringify(cached, null, 2), 'utf8');
        cacheHit = true;
        console.log(`[review] cache HIT (content) project="${project}" hash=${sourceHash.slice(0, 12)}…`);
      } else {
        // Delete the poisoned/stale entry so it can't trip us again.
        try { fs.unlinkSync(contentCachePath); console.log(`[review] removed stale cache entry ${sourceHash.slice(0, 12)}…`); } catch {}
      }
    } catch {}
  }
  if (!cacheHit) {
    console.log(`[review] cache MISS project="${project}" hash=${sourceHash.slice(0, 12)}…`);
  }

  // ─── Call AI Core (unless the cache already answered) ───────────────────
  // Captured from the main review LLM call for the agent audit log (AGENT_AUDIT_LOG).
  let reviewUsage = null;
  let reviewModel = null;
  if (!cacheHit) {
    // Collect source files to inline into the prompt.
    const files = collectSourceFiles(uploadDir);
    if (files.length === 0) {
      return sendJson(res, 400, {
        ok: false,
        error: `No source files found under uploads/${project}/ (sidecar folders .functional-design and .client-suggestions excluded).`,
      });
    }
    const totalChars = files.reduce((n, f) => n + f.content.length, 0);
    const approxTokens = Math.round(totalChars / 4);
    console.log(`[review] inlining ${files.length} files, ${totalChars} chars (~${approxTokens} tokens)`);
    if (approxTokens > 170_000) {
      console.warn(`[review] WARNING: project is very large (~${approxTokens} tokens). May exceed model context.`);
    }

    // ─── Governance-brain pre-pass (deterministic grounding) ────────────────
    // Before asking the model to review, verify SAP objects + lint ABAP against
    // the s4pc clean-core brain, and inline the results as authoritative facts.
    // Best-effort: any failure leaves brainBlock empty and the review proceeds.
    let brainBlock = '';
    try {
      const bp = await runBrainPrepass(files);
      brainBlock = bp.block || '';
      if (brainBlock) console.log(`[review][brain] facts injected — ${bp.stats}`);
      else console.log(`[review][brain] no facts injected (${bp.skipped || 'n/a'})`);
    } catch (e) {
      console.warn(`[review][brain] pre-pass failed (continuing without brain): ${e.message}`);
    }

    // Build the user message. The agent's system prompt (loaded from
    // sap-code-reviewer.md) handles HOW to review; the user message supplies
    // WHAT to review plus the one critical behavioral override: no filesystem
    // access, return JSON inline.
    const userMessage =
      `Project name: ${project}\n\n` +
      `IMPORTANT — SDK MODE:\n` +
      `You are running via the Anthropic Messages API, NOT the Claude Code CLI. You have NO file-system access.\n` +
      `All source files to review are inlined below in the SOURCE FILES section. Do not mention Read/Write/Edit tools.\n` +
      `Return the review as a single JSON object in your reply — no prose, no markdown fences, no preamble, no trailing commentary.\n\n` +
      (schemaSample
        ? `===== FINDINGS SCHEMA (follow this shape exactly) =====\n${schemaSample}\n===== END SCHEMA =====\n\n`
        : '') +
      suggestionsBlock +
      brainBlock +
      `\n===== SOURCE FILES (${files.length} files, ${totalChars} chars) =====\n` +
      files.map(f => `### File: ${f.relativePath}\n\`\`\`\n${f.content}\n\`\`\`\n`).join('\n') +
      `\n===== END SOURCE FILES =====\n\n` +
      `Final instruction: respond with ONLY the JSON object matching the schema above. ` +
      `Start your reply with "{" and end with "}". No other characters before, after, or around the JSON.`;

    // Fire the two LLM calls in parallel: main code review + isolated FD analysis.
    console.log(`[review] calling AI Core for project="${project}"`);
    const reviewPromise = invokeClaude({
      system: agentBody,
      userMessage,
      maxTokens: 32000,
    }).catch(err => ({ _error: err.message }));

    const fdAnalysisPromise = functionalDesign
      ? runFdAnalysis(functionalDesign, project).catch(e => {
          console.warn(`[fd-analysis] threw: ${e.message}`);
          return null;
        })
      : Promise.resolve(null);

    const [reviewResult, fdAnalysisResult] = await Promise.all([reviewPromise, fdAnalysisPromise]);

    if (reviewResult && typeof reviewResult === 'object' && reviewResult._error) {
      return sendJson(res, 502, {
        ok: false,
        stage: 'review',
        error: 'AI Core call failed: ' + reviewResult._error,
      });
    }

    // invokeClaude returns { text, usage, model } — keep usage/model for the audit log.
    reviewUsage = (reviewResult && reviewResult.usage) || null;
    reviewModel = (reviewResult && reviewResult.model) || null;

    // Parse the JSON findings out of the response.
    const responseText = String((reviewResult && reviewResult.text) || '');
    const stripped = responseText.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
    const jsonText = extractJsonObject(stripped);
    if (!jsonText) {
      // Save the raw response for debugging.
      try {
        const logPath = path.join(ROOT, 'reports', `${project}-review.log.txt`);
        fs.writeFileSync(logPath, `No JSON object found in model response.\n\n--- RESPONSE ---\n${responseText}\n`, 'utf8');
      } catch {}
      return sendJson(res, 502, {
        ok: false,
        stage: 'parse',
        error: 'Model did not return a JSON object. See reports/' + project + '-review.log.txt for the raw response.',
        preview: responseText.slice(0, 1000),
      });
    }

    let findings;
    try { findings = JSON.parse(jsonText); }
    catch (_e1) {
      try { findings = JSON.parse(jsonText.replace(/,\s*([}\]])/g, '$1')); }
      catch (e2) {
        return sendJson(res, 502, {
          ok: false,
          stage: 'parse',
          error: 'Findings JSON parse failed: ' + e2.message,
          preview: jsonText.slice(0, 1000),
        });
      }
    }

    // Stamp provenance + merge FD analysis result.
    findings._sourceHash = sourceHash;
    findings._backend    = 'aicore';
    findings._brainUsed  = Boolean(brainBlock);
    findings._reviewedAt = findings.reviewedAt || new Date().toISOString();
    if (fdAnalysisResult && typeof fdAnalysisResult.recommended === 'string' && fdAnalysisResult.recommended.trim()) {
      findings.suggestedApproach = fdAnalysisResult.recommended.trim();
      findings.approachAnalysis  = fdAnalysisResult;
    }

    // Write the findings file.
    try { fs.mkdirSync(path.dirname(findingsPath), { recursive: true }); } catch {}
    fs.writeFileSync(findingsPath, JSON.stringify(findings, null, 2), 'utf8');
    console.log(`[review] wrote findings path=${findingsPath}`);

    // Populate the content-addressed cache.
    try {
      fs.mkdirSync(contentCacheDir, { recursive: true });
      fs.writeFileSync(contentCachePath, JSON.stringify(findings, null, 2), 'utf8');
      console.log(`[review] content cache populated at .cache/${sourceHash.slice(0, 12)}….json`);
    } catch (e) {
      console.warn('[review] could not write content cache:', e.message);
    }
  }

  // ─── Export Excel + PDF (unchanged) ─────────────────────────────────────
  const exportEnv = { ...process.env };
  if (clientAliases) exportEnv.MASK_CLIENT = clientAliases;
  const [excel, pdf] = await Promise.all([
    runProcess(process.execPath, ['scripts/export-excel.js', project], { env: exportEnv }),
    runProcess(process.execPath, ['scripts/export-pdf.js',   project], { env: exportEnv }),
  ]);
  const xlsxPath = path.join(ROOT, 'reports', `${project}-review.xlsx`);
  const pdfPath  = path.join(ROOT, 'reports', `${project}-review.pdf`);
  const xlsxExists = fs.existsSync(xlsxPath);
  const pdfExists  = fs.existsSync(pdfPath);

  let findings = null;
  try { findings = JSON.parse(fs.readFileSync(findingsPath, 'utf8')); } catch {}

  const list = findings && Array.isArray(findings.findings) ? findings.findings : [];
  const categoryBreakdown = list.reduce((acc, f) => {
    const cat = (f.category || 'other').toLowerCase();
    if (!acc[cat]) acc[cat] = { high: 0, medium: 0, low: 0, total: 0 };
    const sev = (f.severity || '').toLowerCase();
    if (acc[cat][sev] !== undefined) acc[cat][sev]++;
    acc[cat].total++;
    return acc;
  }, {});
  const blocksTransport = list.filter(f => f.blocksTransport === true).length;

  const fdDir = path.join(uploadDir, FUNCTIONAL_DESIGN_DIR);
  const csDir = path.join(uploadDir, CLIENT_SUGGESTIONS_DIR);
  const fdCount = fs.existsSync(fdDir) ? fs.readdirSync(fdDir).filter(n => /\.(docx?|DOCX?)$/.test(n)).length : 0;
  const csCount = fs.existsSync(csDir) ? fs.readdirSync(csDir).filter(n => /\.(txt|xlsx)$/i.test(n)).length : 0;

  // Audit log to the HDI container (best-effort, non-blocking — never delays or
  // fails the review response). Reviewer is captured only if the approuter forwards
  // it; otherwise null. Fire-and-forget.
  if (hanaLogger.isEnabled()) {
    const sev = (findings && findings.summary) || {};
    hanaLogger.logReview({
      reviewedAt: findings && (findings.reviewedAt || findings._reviewedAt),
      project,
      technologies: findings && findings.technologies,
      total: list.length,
      high: sev.high, medium: sev.medium, low: sev.low,
      blocksTransport,
      suggestedApproach: findings && findings.suggestedApproach,
      brainUsed: Boolean(findings && findings._brainUsed),
      cached: cacheHit,
      sourceHash,
      reviewer: extractReviewer(req),
    })
      .then(r => console.log(`[review][audit] ${r.ok ? 'row written' : 'skipped: ' + (r.skipped || r.error)}`))
      .catch(e => console.warn('[review][audit] unexpected:', e.message));

    // Agent run log (AGENT_AUDIT_LOG) — one row per agent execution, carrying a
    // SMART outcome message, the LLM model used, and tokens consumed. The MESSAGE
    // states whether the output was correctly generated and summarises the result.
    // Best-effort / non-blocking, like logReview.
    const totalFindings = list.length;
    const agentMsg = cacheHit
      ? `Served from cache: ${totalFindings} findings (${sev.high || 0}H/${sev.medium || 0}M/${sev.low || 0}L)${blocksTransport ? ', transport-blocking' : ''}.`
      : `Review completed, output JSON valid: ${totalFindings} findings (${sev.high || 0}H/${sev.medium || 0}M/${sev.low || 0}L)${blocksTransport ? ', transport-blocking' : ''}.`;
    const agentTokens = reviewUsage ? ((reviewUsage.input_tokens || 0) + (reviewUsage.output_tokens || 0)) : 0;
    hanaLogger.logAgentAudit({
      user: extractReviewer(req),
      agentName: 'sap-code-reviewer',
      llmModel: cacheHit ? '(cache)' : (reviewModel || process.env.AICORE_DEPLOYMENT_ID || null),
      tokens: agentTokens,
      message: agentMsg,
    })
      .then(r => console.log(`[review][agent-audit] ${r.ok ? 'row written' : 'skipped: ' + (r.skipped || r.error)}`))
      .catch(e => console.warn('[review][agent-audit] unexpected:', e.message));
  }

  return sendJson(res, 200, {
    ok: true,
    project,
    xlsxUrl: xlsxExists ? `/reports/${project}-review.xlsx` : null,
    pdfUrl:  pdfExists  ? `/reports/${project}-review.pdf`  : null,
    summary: findings && findings.summary,
    technologies: findings && findings.technologies,
    suggestedApproach: findings && findings.suggestedApproach,
    counts: findings && { total: list.length },
    functionalDesignFiles: fdCount,
    clientSuggestionsFiles: csCount,
    categoryBreakdown,
    blocksTransport,
    cached: cacheHit,
    sourceHash: sourceHash.slice(0, 12),
    excelStdout: excel.stdout.slice(-2000),
    excelStderr: excel.stderr.slice(-2000),
    pdfStdout:   pdf.stdout.slice(-1000),
    pdfStderr:   pdf.stderr.slice(-1000),
  });
}

function handleStatus(req, res, url) {
  const project = sanitizeProject(url.searchParams.get('project'));
  if (!project) return sendJson(res, 400, { ok: false, error: 'project required' });
  const xlsx = path.join(ROOT, 'reports', `${project}-review.xlsx`);
  const pdf  = path.join(ROOT, 'reports', `${project}-review.pdf`);
  sendJson(res, 200, {
    ok: true,
    xlsx: fs.existsSync(xlsx),
    pdf:  fs.existsSync(pdf),
    xlsxUrl: fs.existsSync(xlsx) ? `/reports/${project}-review.xlsx` : null,
    pdfUrl:  fs.existsSync(pdf)  ? `/reports/${project}-review.pdf`  : null,
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }

  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/editer.html')) {
    return serveStatic(req, res, 'editer.html');
  }
  if (req.method === 'GET' && url.pathname.startsWith('/reports/')) {
    return serveStatic(req, res, url.pathname.replace(/^\//, ''));
  }
  if (req.method === 'GET' && url.pathname === '/api/status') {
    return handleStatus(req, res, url);
  }
  if (req.method === 'PUT' && url.pathname.startsWith('/api/upload/')) {
    return handleUpload(req, res, url);
  }
  if (req.method === 'PUT' && url.pathname.startsWith('/api/upload-suggestions/')) {
    return handleUploadSuggestions(req, res, url);
  }
  if (req.method === 'DELETE' && url.pathname.startsWith('/api/upload-suggestions/')) {
    return handleClearSuggestions(req, res, url);
  }
  if (req.method === 'PUT' && url.pathname.startsWith('/api/upload-fd/')) {
    return handleUploadFd(req, res, url);
  }
  if (req.method === 'DELETE' && url.pathname.startsWith('/api/upload-fd/')) {
    return handleClearFd(req, res, url);
  }
  if (req.method === 'POST' && url.pathname === '/api/reset') {
    return handleReset(req, res);
  }
  if (req.method === 'GET' && url.pathname === '/api/health') {
    const required = ['AICORE_CLIENT_ID', 'AICORE_CLIENT_SECRET', 'AICORE_AUTH_URL', 'AICORE_BASE_URL', 'AICORE_DEPLOYMENT_ID'];
    const missing = required.filter(k => !process.env[k]);
    // Optional live brain probe: /api/health?brain=1 tries an MCP initialize.
    let brainStatus = { configured: brain.isBrainEnabled() };
    if (url.searchParams.get('brain') === '1' && brain.isBrainEnabled()) {
      brainStatus = { configured: true, ...(await brain.ping()) };
    }
    return sendJson(res, 200, {
      ok: missing.length === 0,
      aiCoreConfigured: missing.length === 0,
      aiCoreMissing: missing,
      aiCoreDeployment: process.env.AICORE_DEPLOYMENT_ID || null,
      aiCoreResourceGroup: process.env.AICORE_RESOURCE_GROUP || 'default',
      brain: brainStatus,
      hana: { configured: hanaLogger.isEnabled() },
      malware: { configured: malware.isEnabled(), failClosed: process.env.MALWARE_SCAN_REQUIRED !== 'false' },
      platform: process.platform,
      cwd: ROOT,
      agentFile: fs.existsSync(path.join(ROOT, '.claude/agents/sap-code-reviewer.md')),
      schemaSample: fs.existsSync(path.join(ROOT, 'samples', 'example-findings.json')),
    });
  }
  if (req.method === 'POST' && url.pathname === '/api/review') {
    return handleReview(req, res);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
});

server.listen(PORT, () => {
  console.log(`SAP Code Reviewer UI running on http://localhost:${PORT}/`);
  console.log(`POST /api/review  { "project": "<name>" }  to trigger a review.`);

  // Startup diagnostic: verify AI Core config.
  const required = ['AICORE_CLIENT_ID', 'AICORE_CLIENT_SECRET', 'AICORE_AUTH_URL', 'AICORE_BASE_URL', 'AICORE_DEPLOYMENT_ID'];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length) {
    console.warn(`[health] WARNING: AI Core credentials missing: ${missing.join(', ')}`);
    console.warn(`[health] Create/update .env in the project root. Review will fail until these are set.`);
  } else {
    console.log(`[health] AI Core configured: deployment=${process.env.AICORE_DEPLOYMENT_ID}, group=${process.env.AICORE_RESOURCE_GROUP || 'default'}`);
  }

  const agentPath = path.join(ROOT, '.claude/agents/sap-code-reviewer.md');
  if (!fs.existsSync(agentPath)) {
    console.warn(`[health] WARNING: agent file missing: ${agentPath}`);
  }
  const schemaPath = path.join(ROOT, 'samples', 'example-findings.json');
  if (!fs.existsSync(schemaPath)) {
    console.warn(`[health] WARNING: findings schema sample missing: ${schemaPath}`);
    console.warn(`[health] Reviews will still run, but the model won't have a schema to follow.`);
  }
});