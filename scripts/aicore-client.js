// scripts/aicore-client.js
// Thin client for SAP Generative AI Hub that replaces the Claude Code CLI spawn.
// Reads credentials from env vars (locally from .env via dotenv; on Kyma from
// the aicore-credentials Secret mounted into the pod).

let cachedToken = null;
let tokenExpiry = 0;

async function getToken() {
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;

  const authUrl = process.env.AICORE_AUTH_URL;
  const clientId = process.env.AICORE_CLIENT_ID;
  const clientSecret = process.env.AICORE_CLIENT_SECRET;

  if (!authUrl || !clientId || !clientSecret) {
    throw new Error(
      'AI Core credentials missing. Check AICORE_AUTH_URL, AICORE_CLIENT_ID, AICORE_CLIENT_SECRET in your .env (local) or Kubernetes Secret (Kyma).'
    );
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const res = await fetch(`${authUrl}/oauth/token`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`AI Core auth failed: HTTP ${res.status} — ${text.slice(0, 500)}`);
  }

  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiry = Date.now() + (data.expires_in - 60) * 1000; // refresh 1 min before expiry
  return cachedToken;
}

async function invokeClaude({ system, userMessage, maxTokens = 16000 }) {
  const baseUrl = process.env.AICORE_BASE_URL;
  const deploymentId = process.env.AICORE_DEPLOYMENT_ID;
  const resourceGroup = process.env.AICORE_RESOURCE_GROUP || 'default';

  if (!baseUrl || !deploymentId) {
    throw new Error('AI Core deployment not configured (AICORE_BASE_URL / AICORE_DEPLOYMENT_ID).');
  }

  const token = await getToken();
  const url = `${baseUrl}/v2/inference/deployments/${deploymentId}/invoke`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'AI-Resource-Group': resourceGroup,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: userMessage }],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    const diag =
      `AI Core inference failed: HTTP ${res.status}\n` +
      `  URL:            ${url}\n` +
      `  resourceGroup:  ${resourceGroup}\n` +
      `  deploymentId:   ${deploymentId}\n` +
      `  response:       ${text.slice(0, 800)}`;
    throw new Error(diag);
  }

  const data = await res.json();
  // Bedrock-via-GenAIHub returns content as an array of blocks; we want the text.
  const textBlock = (data.content || []).find(b => b.type === 'text');
  if (!textBlock) {
    throw new Error('No text block in Claude response: ' + JSON.stringify(data).slice(0, 500));
  }
  // Return the text plus token usage + the model id, so callers can audit-log them.
  // data.usage = { input_tokens, output_tokens }; data.model = e.g. the Claude model id.
  return { text: textBlock.text, usage: data.usage || null, model: data.model || null };
}

// Helper your server.js already needs: collect all files from an upload folder
// into a single prompt string, same format the CLI used to see via stdin.
function buildReviewPrompt(project, files) {
  const header = `Review the SAP project "${project}". The following files make up the project:\n\n`;
  const body = files
    .map(f => `### File: ${f.relativePath}\n\`\`\`\n${f.content}\n\`\`\`\n`)
    .join('\n');
  const footer =
    '\n\nProduce the review as a single JSON object matching the schema in your agent instructions. Return JSON only, no prose before or after.';
  return header + body + footer;
}

function collectFiles(uploadDir) {
  const fs = require('fs');
  const path = require('path');
  const out = [];
  function walk(dir, prefix = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        // Skip binary extensions, lock files, node_modules
        if (/\.(png|jpg|jpeg|gif|ico|lock)$/i.test(entry.name)) continue;
        const content = fs.readFileSync(full, 'utf8');
        out.push({ relativePath: rel, content });
      }
    }
  }
  walk(uploadDir);
  return out;
}

module.exports = { invokeClaude, buildReviewPrompt, collectFiles };