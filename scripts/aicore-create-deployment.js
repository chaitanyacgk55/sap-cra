// Create a Claude Opus 4.8 configuration + deployment inside the
// `code-reviewer` resource group, mirroring the one in `default`.
// Polls until status = RUNNING (or until timeout), then prints the
// new deployment ID ready to paste into AICORE_DEPLOYMENT_ID.
//
// Run:  node scripts/aicore-create-deployment.js
//
// Env (from .env): AICORE_AUTH_URL, AICORE_CLIENT_ID, AICORE_CLIENT_SECRET,
//                  AICORE_BASE_URL, AICORE_RESOURCE_GROUP (default: code-reviewer)

require('dotenv').config();

const TARGET_GROUP = process.env.AICORE_RESOURCE_GROUP || 'code-reviewer';
const SCENARIO_ID = 'foundation-models';
const EXECUTABLE_ID = 'aws-bedrock';
const MODEL_NAME = 'anthropic--claude-4.8-opus';
const MODEL_VERSION = 'latest';
const CONFIG_NAME = 'claude-opus-code-reviewer';

async function getToken() {
  const authUrl = process.env.AICORE_AUTH_URL;
  const basic = Buffer.from(`${process.env.AICORE_CLIENT_ID}:${process.env.AICORE_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(`${authUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Authorization': `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error(`auth failed HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()).access_token;
}

async function createConfiguration(token, baseUrl) {
  const body = {
    name: CONFIG_NAME,
    scenarioId: SCENARIO_ID,
    executableId: EXECUTABLE_ID,
    parameterBindings: [
      { key: 'modelName',    value: MODEL_NAME },
      { key: 'modelVersion', value: MODEL_VERSION },
    ],
    inputArtifactBindings: [],
  };
  const res = await fetch(`${baseUrl}/v2/lm/configurations`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'AI-Resource-Group': TARGET_GROUP,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`create config HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()).id;
}

async function createDeployment(token, baseUrl, configurationId) {
  const res = await fetch(`${baseUrl}/v2/lm/deployments`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'AI-Resource-Group': TARGET_GROUP,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ configurationId }),
  });
  if (!res.ok) throw new Error(`create deployment HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()).id;
}

async function getDeployment(token, baseUrl, deploymentId) {
  const res = await fetch(`${baseUrl}/v2/lm/deployments/${deploymentId}`, {
    headers: { 'Authorization': `Bearer ${token}`, 'AI-Resource-Group': TARGET_GROUP },
  });
  if (!res.ok) throw new Error(`get deployment HTTP ${res.status}: ${await res.text()}`);
  return await res.json();
}

(async () => {
  const baseUrl = process.env.AICORE_BASE_URL;
  if (!baseUrl) { console.error('Missing AICORE_BASE_URL in .env'); process.exit(1); }

  console.log(`Creating Claude Opus 4.8 deployment in resource group: ${TARGET_GROUP}`);
  console.log('');

  const token = await getToken();

  // 1. Create configuration
  console.log('[1/3] Creating configuration…');
  const configId = await createConfiguration(token, baseUrl);
  console.log(`      configurationId = ${configId}`);

  // 2. Create deployment
  console.log('[2/3] Creating deployment…');
  const deploymentId = await createDeployment(token, baseUrl, configId);
  console.log(`      deploymentId    = ${deploymentId}`);

  // 3. Poll until RUNNING
  console.log('[3/3] Waiting for RUNNING status (up to 5 minutes)…');
  const start = Date.now();
  const deadline = start + 5 * 60 * 1000;
  let last = '';
  while (Date.now() < deadline) {
    const d = await getDeployment(token, baseUrl, deploymentId);
    if (d.status !== last) {
      console.log(`      [${Math.round((Date.now()-start)/1000)}s] status=${d.status}`);
      last = d.status;
    }
    if (d.status === 'RUNNING') {
      console.log('');
      console.log('✓ Deployment is RUNNING.');
      console.log('');
      console.log('Add these to your .env (replacing existing lines):');
      console.log('----------------------------------------');
      console.log(`AICORE_DEPLOYMENT_ID=${deploymentId}`);
      console.log(`AICORE_RESOURCE_GROUP=${TARGET_GROUP}`);
      console.log('----------------------------------------');
      console.log('');
      console.log('Then restart the server and click Review.');
      return;
    }
    if (d.status === 'DEAD' || d.status === 'STOPPED') {
      throw new Error(`Deployment entered terminal state ${d.status}`);
    }
    await new Promise(r => setTimeout(r, 10_000));
  }
  console.log('');
  console.log(`⚠ Timed out. Deployment ${deploymentId} is still starting.`);
  console.log(`   Re-run:  node scripts/aicore-list-deployments.js  to check status.`);
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
