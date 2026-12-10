# Deploy SAP Code Reviewer to BTP Kyma + Work Zone

Step-by-step cookbook. Run every command from the project root
(`C:\Users\chaitanya.kakade\OneDrive - Accenture\Desktop\SAP-Code-Reviewer`)
unless stated otherwise. Everything is one-shot except the BTP Cockpit clicks.

Total time once prerequisites are in place: **~30 minutes**.

---

## 0. One-time prerequisites

| # | What | Where | Notes |
|---|------|-------|-------|
| 0.1 | Kyma runtime entitled + provisioned | BTP Cockpit → Entitlements | 20–40 min to provision. Skip if already done. |
| 0.2 | Kubeconfig downloaded + kubectl works | BTP Cockpit → Kyma → **Kubeconfig** | Save as `%USERPROFILE%\.kube\config`. Verify: `kubectl get ns` returns namespaces incl. `kyma-system`. |
| 0.3 | Docker Desktop running | Local | `docker ps` must succeed. |
| 0.4 | GitHub Personal Access Token with `write:packages` and `read:packages` | <https://github.com/settings/tokens/new?scopes=write:packages,read:packages> | Needed to push to GHCR. Save the token. |
| 0.5 | Work Zone (standard or advanced edition) subscribed | BTP Cockpit → Instances & Subscriptions | Subscribe if not already. |

---

## 1. Create the XSUAA service instance + binding (Kyma way)

> **Why the Cockpit wizard's "Next" is disabled for Kyma:** the *Instances and
> Subscriptions → Create* wizard only targets Cloud Foundry spaces. Kyma has no CF
> space, so the button stays greyed out. In Kyma you create the service instance
> **inside the cluster** — either from the Kyma Dashboard (below) or with `kubectl`.
> The binding then drops the XSUAA credentials into a Secret in your namespace.

First make sure the namespace exists (safe to run now; step 5 repeats it harmlessly):

```powershell
kubectl apply -f k8s/namespace.yaml
```

### 1a. Create the instance + binding from the Kyma Dashboard (recommended)

1. BTP Cockpit → your subaccount → **Kyma** → **Link to dashboard** (opens the Kyma Dashboard).
2. Top-left namespace dropdown → select **`sap-cra`**.
3. Left menu → **Service Management → Service Instances → Create Service Instance**:
   - **Name:** `sap-cra-xsuaa`
   - **Offering:** `xsuaa` (Authorization and Trust Management Service)
   - **Plan:** `application`
   - **Parameters:** switch to the **YAML/JSON** tab and paste the *contents* of
     [`xs-security.json`](xs-security.json). Click **Create**.
4. Wait until the instance shows **status: provisioned** (a few seconds), then
   left menu → **Service Bindings → Create Service Binding**:
   - **Name:** `sap-cra-xsuaa-binding`
   - **Service Instance:** `sap-cra-xsuaa`
   - Click **Create**.

The binding creates a Kubernetes Secret named `sap-cra-xsuaa-binding` in the
`sap-cra` namespace containing the XSUAA credentials. Pull the values you need for
the APIRule (step 9) straight out of it:

```powershell
# clientid / clientsecret / url / xsappname — handy to confirm the binding worked
kubectl get secret sap-cra-xsuaa-binding -n sap-cra -o jsonpath="{.data.url}" | %{ [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_)) }
```

That `url` (e.g. `https://<XSUAA_SUBDOMAIN>.authentication.<REGION>.hana.ondemand.com`)
gives you the two placeholders the APIRule needs:

- **`<XSUAA_SUBDOMAIN>`** = the first label of that host
- **`<REGION>`** = the region segment (e.g. `eu10`, `us10`)

### 1b. Or create it with kubectl (scriptable alternative)

If you prefer YAML over clicking, apply [`k8s/xsuaa.yaml`](k8s/xsuaa.yaml) (created
below) which defines both the `ServiceInstance` and `ServiceBinding`:

```powershell
kubectl apply -f k8s/xsuaa.yaml
kubectl get serviceinstance,servicebinding -n sap-cra
```

Wait for both to report `READY: True`.

---

## 2. Build the Docker image

```powershell
docker build -t ghcr.io/chaitanyacgk55/sap-cra:v1 .
```

Smoke-test it locally before pushing:

```powershell
docker run --rm -p 5757:5757 --env-file .env ghcr.io/chaitanyacgk55/sap-cra:v1
```

Open <http://localhost:5757/> in a browser — you should see the familiar UI. Ctrl+C to stop.

---

## 3. Push the image to GHCR

```powershell
# Log in to GHCR (use the PAT from step 0.4, NOT your GitHub password)
echo <YOUR_GITHUB_PAT> | docker login ghcr.io -u chaitanyacgk55 --password-stdin

# Push
docker push ghcr.io/chaitanyacgk55/sap-cra:v1
```

Confirm at <https://github.com/chaitanyacgk55?tab=packages>.

---

## 4. Point kubectl at your Kyma cluster

```powershell
# Confirm context
kubectl config current-context
kubectl get ns
```

If `current-context` is empty, re-download the kubeconfig from BTP Cockpit → Kyma → **Kubeconfig**.

---

## 5. Create namespace + image-pull secret

```powershell
kubectl apply -f k8s/namespace.yaml

kubectl create secret docker-registry ghcr-pull `
  --namespace sap-cra `
  --docker-server=ghcr.io `
  --docker-username=chaitanyacgk55 `
  --docker-password=<YOUR_GITHUB_PAT>
```

---

## 6. Create the main Secret (AI Core + XSUAA credentials)

Build the Secret from your `.env` plus a few values pulled out of `xsuaa-key.json`.

From `xsuaa-key.json` (opened in any editor), grab the following five values:

| Field in xsuaa-key.json | → export as env var |
|---|---|
| `clientid`              | `XSUAA_CLIENT_ID`      |
| `clientsecret`          | `XSUAA_CLIENT_SECRET`  |
| `url`                   | `XSUAA_URL`            |
| `xsappname`             | `XSUAA_XSAPPNAME`      |
| `uaadomain`             | `XSUAA_UAA_DOMAIN`     |

Create a plain-text `xsuaa.env` file (gitignored, same format as `.env`):

```ini
XSUAA_CLIENT_ID=sb-sap-cra!t123456
XSUAA_CLIENT_SECRET=<redacted>
XSUAA_URL=https://<subdomain>.authentication.sap.hana.ondemand.com
XSUAA_XSAPPNAME=sap-cra!t123456
XSUAA_UAA_DOMAIN=authentication.sap.hana.ondemand.com
```

Then create the Kubernetes Secret from both env files:

```powershell
kubectl create secret generic sap-cra-secrets `
  --namespace sap-cra `
  --from-env-file=.env `
  --from-env-file=xsuaa.env
```

Verify:

```powershell
kubectl get secret sap-cra-secrets -n sap-cra -o jsonpath='{.data}' | ConvertFrom-Json | Get-Member -MemberType NoteProperty | Select Name
```

You should see 11 keys (6 from `.env` + 5 from `xsuaa.env`).

---

## 7. Create the PVC

```powershell
kubectl apply -f k8s/pvc.yaml
kubectl get pvc -n sap-cra
```

Status should become `Bound` within 30 seconds.

---

## 8. Deploy + expose

```powershell
kubectl apply -f k8s/deployment.yaml
kubectl apply -f k8s/service.yaml
```

Watch the pod come up:

```powershell
kubectl get pods -n sap-cra -w
```

Wait for `1/1 Running`. Then check startup logs:

```powershell
kubectl logs -n sap-cra deploy/sap-cra --tail=50
```

Expected:

```
SAP Code Reviewer UI running on http://localhost:5757/
[health] AI Core configured: deployment=d695aea1a160ae51, group=code-reviewer
```

---

## 9. Edit and apply the APIRule

Find your Kyma subdomain:

```powershell
kubectl get configmap shoot-info -n kube-system -o jsonpath='{.data.domain}'
```

Example output: `c-1234567.kyma.ondemand.com`.

Also from `xsuaa-key.json`, note:

- `url` → e.g. `https://my-subacc.authentication.eu10.hana.ondemand.com`
  - `<XSUAA_SUBDOMAIN>` is `my-subacc`
  - `<REGION>` is `eu10`

Open `k8s/apirule.yaml` and replace the three placeholders:

| Placeholder | With |
|---|---|
| `<KYMA_SUBDOMAIN>` | `c-1234567.kyma.ondemand.com` |
| `<XSUAA_SUBDOMAIN>` (twice) | `my-subacc` |
| `<REGION>` (twice) | `eu10` |

Apply:

```powershell
kubectl apply -f k8s/apirule.yaml
```

Verify:

```powershell
kubectl get apirule -n sap-cra
```

Status column should read `OK`.

Your app is now live at:

```
https://sap-cra.c-1234567.kyma.ondemand.com
```

(Opening it directly in a browser will hit the JWT gate — expected. The tile in the next
step takes care of login.)

---

## 10. Assign the Role Collection

The `SAPCodeReviewer_Reviewer` role collection was created automatically when you uploaded
`xs-security.json`. Assign it to each reviewer:

- BTP Cockpit → **Users** → pick the reviewer → **Role Collections** → **Assign Role Collection**
- Pick `SAPCodeReviewer_Reviewer` → **Assign**.

Repeat for each person who needs access.

---

## 11. Create the Work Zone tile

BTP Cockpit → **Instances and Subscriptions** → open your **SAP Build Work Zone** subscription.

In Work Zone Site Manager:

1. **Channel Manager → Content Explorer → Create → External Content Package** (or use an
   existing custom content package).
2. **Content Manager → My Content → Create → Tile**:
   - **Title:** `SAP Code Reviewer`
   - **Subtitle:** `Automated code & extensibility review`
   - **Icon:** `sap-icon://inspection` (or any appropriate Fiori icon)
   - **URL:** `https://sap-cra.<YOUR_KYMA_SUBDOMAIN>` (from step 9)
   - **Opens in:** **New Window**
   - **Semantic Object:** `SAPCodeReviewer`
   - **Action:** `review`
3. Add the tile to a **Group** inside a **Site** that reviewers already see.
4. **Publish** the site.

---

## 12. End-to-end verification

1. The reviewer opens Work Zone (their usual launchpad URL).
2. The **SAP Code Reviewer** tile appears (because they have the role collection).
3. Click → new window opens → XSUAA login is silent (SSO) → the reviewer sees the familiar
   SAP Code Reviewer UI.
4. Upload a small test project → click Review. In pod logs:

   ```powershell
   kubectl logs -n sap-cra deploy/sap-cra -f
   ```

   You should see:

   ```
   [review] cache MISS project="sap-app-…" hash=…
   [review] inlining N files, M chars (~K tokens)
   [review] calling AI Core for project="sap-app-…"
   [review] wrote findings path=…/reports/sap-app-…-findings.json
   ✓ Excel report written: reports/sap-app-…-review.xlsx
   ```

---

## Common issues

| Symptom | Fix |
|---|---|
| Pod stuck at `ImagePullBackOff` | `kubectl describe pod -n sap-cra` → look at the pull error. Usually the `ghcr-pull` secret is wrong — recreate step 5. |
| Pod `CrashLoopBackOff`, logs show missing env var | Secret was created with wrong keys. Re-run step 6; make sure both files use `KEY=VALUE` lines, no quotes. |
| APIRule status not `OK` | `kubectl describe apirule sap-cra -n sap-cra` → surfaces validation errors (missing host, wrong gateway). Usually the `<KYMA_SUBDOMAIN>` wasn't replaced. |
| Browser hits `401` on tile click | User hasn't been assigned `SAPCodeReviewer_Reviewer` role collection (step 10). |
| CORS error when server is accessed from the tile | Not possible — the tile opens the app in a new window at the same origin as the page it serves. If seen, look elsewhere (adblocker, proxy). |
| Review hangs forever | `kubectl logs -n sap-cra deploy/sap-cra --tail=200` and check for `AI Core inference failed` — the enriched error in `aicore-client.js` will tell you deployment/resource-group mismatch. |

---

## Upgrades

Rebuild and redeploy:

```powershell
docker build -t ghcr.io/chaitanyacgk55/sap-cra:v2 .
docker push ghcr.io/chaitanyacgk55/sap-cra:v2

# Bump image tag in the Deployment
kubectl set image -n sap-cra deploy/sap-cra server=ghcr.io/chaitanyacgk55/sap-cra:v2
kubectl rollout status -n sap-cra deploy/sap-cra
```

No Work Zone changes needed — the tile URL stays the same.

---

## Teardown

```powershell
kubectl delete -f k8s/apirule.yaml
kubectl delete -f k8s/deployment.yaml -f k8s/service.yaml -f k8s/pvc.yaml
kubectl delete secret sap-cra-secrets ghcr-pull -n sap-cra
kubectl delete -f k8s/namespace.yaml
```

Then in BTP Cockpit: delete the XSUAA instance, the Work Zone tile, and the role collection assignment.
