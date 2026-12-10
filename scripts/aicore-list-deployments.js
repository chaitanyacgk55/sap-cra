// Lists every AI Core deployment visible with your current credentials,
// grouped by resource group. Use when a 404 "Deployment not found" error
// hits so you can see what DOES exist versus what you asked for.
//
// Run:  node scripts/aicore-list-deployments.js
//
// Requires the same env vars as the server (loaded via dotenv):
//   AICORE_AUTH_URL, AICORE_CLIENT_ID, AICORE_CLIENT_SECRET,
//   AICORE_BASE_URL  (optional:  AICORE_RESOURCE_GROUP)

require('dotenv').config();

async function getToken() {
  const authUrl = process.env.AICORE_AUTH_URL;
  const clientId = process.env.AICORE_CLIENT_ID;
  const clientSecret = process.env.AICORE_CLIENT_SECRET;
  if (!authUrl || !clientId || !clientSecret) {
    throw new Error('Missing AICORE_AUTH_URL / CLIENT_ID / CLIENT_SECRET in .env');
  }
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const res = await fetch(`${authUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Authorization': `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error(`auth failed HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()).access_token;
}

async function listResourceGroups(token, baseUrl) {
  const res = await fetch(`${baseUrl}/v2/admin/resourceGroups`, {
    headers: { 'Authorization': `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`list resourceGroups HTTP ${res.status}: ${await res.text()}`);
  const j = await res.json();
  return (j.resources || []).map(r => r.resourceGroupId);
}

async function listDeployments(token, baseUrl, resourceGroup) {
  const res = await fetch(`${baseUrl}/v2/lm/deployments`, {
    headers: { 'Authorization': `Bearer ${token}`, 'AI-Resource-Group': resourceGroup },
  });
  if (!res.ok) return { error: `HTTP ${res.status} ${await res.text().then(t => t.slice(0, 200))}` };
  const j = await res.json();
  return { resources: j.resources || [] };
}

async function listConfigurations(token, baseUrl, resourceGroup) {
  const res = await fetch(`${baseUrl}/v2/lm/configurations`, {
    headers: { 'Authorization': `Bearer ${token}`, 'AI-Resource-Group': resourceGroup },
  });
  if (!res.ok) return { error: `HTTP ${res.status} ${await res.text().then(t => t.slice(0, 200))}` };
  const j = await res.json();
  return { resources: j.resources || [] };
}

(async () => {
  const baseUrl = process.env.AICORE_BASE_URL;
  const wantedId = process.env.AICORE_DEPLOYMENT_ID;
  const wantedGroup = process.env.AICORE_RESOURCE_GROUP || 'default';
  if (!baseUrl) { console.error('Missing AICORE_BASE_URL in .env'); process.exit(1); }

  console.log('AI Core base URL:', baseUrl);
  console.log('Your .env wants :', `deployment=${wantedId}, group=${wantedGroup}`);
  console.log('');

  const token = await getToken();

  let groups;
  try { groups = await listResourceGroups(token, baseUrl); }
  catch (e) {
    console.warn('(could not list resource groups — falling back to just the one in .env):', e.message);
    groups = [wantedGroup];
  }
  console.log(`Resource groups in this tenant (${groups.length}):`, groups.join(', '));
  console.log('');

  let foundIt = false;
  for (const g of groups) {
    const dRes = await listDeployments(token, baseUrl, g);
    const cRes = await listConfigurations(token, baseUrl, g);

    // Deployments
    if (dRes.error) console.log(`[${g}] deployments: ${dRes.error}`);
    else if (!dRes.resources.length) console.log(`[${g}]  (no deployments)`);
    else {
      console.log(`[${g}]  ${dRes.resources.length} deployment(s):`);
      for (const d of dRes.resources) {
        const mark = d.id === wantedId ? '  <<< YOUR .env DEPLOYMENT_ID' : '';
        if (d.id === wantedId) foundIt = { group: g, status: d.status, scenarioId: d.scenarioId };
        console.log(
          `   id=${d.id}  status=${d.status}  scenario=${d.scenarioId || '-'}` +
          (d.details?.resources?.backend_details?.model?.name ? `  model=${d.details.resources.backend_details.model.name}` : '') +
          mark
        );
      }
    }

    // Configurations (what you could deploy from in this group)
    if (cRes.error) console.log(`[${g}] configurations: ${cRes.error}`);
    else if (!cRes.resources.length) console.log(`[${g}]  (no configurations)`);
    else {
      console.log(`[${g}]  ${cRes.resources.length} configuration(s):`);
      for (const c of cRes.resources) {
        const model = (c.parameterBindings || []).find(p => p.key === 'modelName')?.value
                   || (c.inputArtifactBindings || []).find(a => /model/i.test(a.key))?.artifactId
                   || '-';
        console.log(
          `   configId=${c.id}  name="${c.name}"  scenario=${c.scenarioId || '-'}  executable=${c.executableId || '-'}  model=${model}`
        );
      }
    }
    console.log('');
  }

  console.log('');
  if (foundIt) {
    console.log(`✓ Your deployment ID ${wantedId} exists in resource group "${foundIt.group}" (status=${foundIt.status}).`);
    if (foundIt.group !== wantedGroup) {
      console.log(`  → Fix: set AICORE_RESOURCE_GROUP=${foundIt.group} in .env (currently "${wantedGroup}").`);
    }
    if (foundIt.status !== 'RUNNING') {
      console.log(`  → Wait: deployment status is "${foundIt.status}" — it must be RUNNING before invoke works.`);
    }
  } else {
    console.log(`✗ Deployment ID ${wantedId} was NOT found in any resource group in this tenant.`);
    console.log('  → Fix: pick a deployment ID from the list above and set AICORE_DEPLOYMENT_ID in .env to match.');
  }
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
