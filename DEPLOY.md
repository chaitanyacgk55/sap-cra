# Deploy SAP Code Reviewer to BTP Kyma + Work Zone

Run every command from the project root
(`C:\Users\chaitanya.kakade\OneDrive - Accenture\Desktop\SAP-Code-Reviewer`)
unless stated otherwise. The whole cluster side is **one command**
(`kubectl apply -k .`); the only manual pieces are the BTP Cockpit clicks.

## Architecture

The app is a Node.js server (upload UI + SAP AI Core code review) with **no
built-in auth**. Everything in front of it provides access control:

```
Work Zone tile (external URL, new window)
      |  https://sap-cra.a0967b4.kyma.ondemand.com
      v
Kyma Istio Gateway   (APIRule v2, noAuth, 900s timeout)
      |  http://sap-cra-approuter:5000
      v
SAP Approuter        (XSUAA OAuth2 login + "Reviewer" scope check)
      |  http://sap-cra:5757  (internal ClusterIP)
      v
sap-cra app          (Node.js UI + AI Core review)
```

The gateway is `noAuth` on purpose: a browser opening the tile carries no bearer
token, and the APIRule `jwt` handler cannot perform an interactive login. The
**Approuter** does the XSUAA auth-code flow and enforces the scope, then forwards
to the internal app.

---

## 0. One-time prerequisites

| # | What | Where / Notes |
|---|------|---------------|
| 0.1 | Kyma runtime entitled + provisioned | BTP Cockpit → Entitlements. 20–40 min to provision. |
| 0.2 | `kubectl` + `kubelogin` installed, Kyma context active | Installed at `%USERPROFILE%\bin` (on PATH). `kubectl get ns` triggers the browser OIDC login and lists namespaces. |
| 0.3 | cluster-admin for your user | A ClusterRoleBinding bound to your email. |
| 0.4 | Kyma **Docker Registry** community module enabled, images built in-cluster | See §2. Images are built by **Kaniko Jobs inside the cluster** (no local Docker, no GitHub Actions) and pushed to the internal registry. |
| 0.5 | `.env` present locally (gitignored) | The six `AICORE_*` vars. Required so the app Secret can be generated at apply time. |
| 0.6 | SAP Build Work Zone subscribed | BTP Cockpit → Instances & Subscriptions. |
| 0.7 | `Launchpad_Admin` role collection assigned to you | To build the Work Zone tile (§5). |

---

## 1. Primary path — deploy the whole stack with Kustomize

From the project root:

```powershell
kubectl apply -k .
```

That single command, driven by [`kustomization.yaml`](kustomization.yaml), creates
**everything**:

- `namespace.yaml` — namespace `sap-cra`
- `xsuaa.yaml` — XSUAA `ServiceInstance` + `ServiceBinding` (the BTP operator drops
  the credentials into the `sap-cra-xsuaa-binding` Secret)
- `pvc.yaml`, `deployment.yaml`, `service.yaml` — the app
- `approuter.yaml` — the Approuter Deployment + Service
- `apirule.yaml` — the v2 APIRule (gateway → approuter)
- **generated `approuter-xsapp` ConfigMap** — from `approuter/xs-app.json`
  (single source of truth; no manual `kubectl create configmap`)
- **generated `sap-cra-secrets` Secret** — from the local gitignored `.env`
  (AI Core creds never enter git)

### Watch it come up

```powershell
kubectl get pods -n sap-cra -w          # both sap-cra and sap-cra-approuter -> 2/2 Running
kubectl get apirule sap-cra -n sap-cra -o jsonpath='{.status.state}'   # Ready
```

> **On a fresh cluster**, the Approuter pod may wait briefly (`ContainerCreating`)
> while the BTP operator reconciles the `sap-cra-xsuaa-binding` Secret — it
> recovers automatically once the binding is `READY`.

Confirm the app is healthy and AI Core is wired up:

```powershell
kubectl logs -n sap-cra deploy/sap-cra -c server --tail=50
# expect:
#   SAP Code Reviewer UI running on http://localhost:5757/
#   [health] AI Core configured: deployment=d695aea1a160ae51, group=code-reviewer
```

The app is now live at `https://sap-cra.a0967b4.kyma.ondemand.com` (opening it
directly 401/redirects to login — expected; the tile handles SSO).

> **Why `apply -k` is the documented path:** one reproducible command, no
> imperative `kubectl create configmap/secret` steps to forget, no drift between
> `approuter/xs-app.json` and the running config, and secrets never live in git.
> The per-file sequence in the Appendix still works and is kept for reference.

---

## 2. Build the images in-cluster (Kaniko → internal registry)

**GitHub is only the code remote.** Images are built *inside* Kyma by Kaniko
Jobs (no Docker daemon) and pushed to Kyma's internal **Docker Registry** module;
the pods pull from there. Nothing goes through GitHub Actions or GHCR.

### 2a. Enable the Docker Registry community module (one time)

Kyma Dashboard → **Modify Modules → Community Modules → Add → `docker-registry`**.
Wait for `Ready`. Then read the cluster-assigned addresses:

```powershell
kubectl get dockerregistry default -n docker-registry -o jsonpath='{.status.internalAccess}'
```

For this cluster: push `dockerregistry.docker-registry.svc.cluster.local:5000`
(in-cluster, stable), pull `localhost:32137` (node port — **cluster-specific**).
The `dockerregistry-config` pull secret is auto-created in `sap-cra`.

> The internal registry is **development-grade** (SAP does not recommend it for
> production). For production, push to an org registry instead and change the
> `--destination` in the Kaniko jobs and the `image:` refs accordingly.

### 2b. Build both images

```powershell
kubectl apply -f k8s/build/kaniko-app.yaml
kubectl apply -f k8s/build/kaniko-approuter.yaml
kubectl -n sap-cra wait --for=condition=complete job/kaniko-build-app --timeout=15m
kubectl -n sap-cra wait --for=condition=complete job/kaniko-build-approuter --timeout=15m
```

Kaniko pulls the build context from the **public** GitHub repo (a code read),
builds the `Dockerfile`s, and pushes `sap-cra:v1` and `sap-cra-approuter:v1` to
the internal registry. Watch a build with
`kubectl -n sap-cra logs job/kaniko-build-app -f`.

> If pull address `localhost:32137` differs on your cluster, update the `image:`
> field in `k8s/deployment.yaml` and `k8s/approuter.yaml`.

---

## 3. The app Secret (AI Core creds) — handled for you

`kubectl apply -k .` generates `sap-cra-secrets` from `.env` automatically, so you
normally do nothing here. For reference, the app reads **only** these six keys
(it has no XSUAA library and never reads `VCAP_SERVICES` — auth is at the
gateway/Approuter):

```
AICORE_CLIENT_ID  AICORE_CLIENT_SECRET  AICORE_AUTH_URL
AICORE_BASE_URL   AICORE_DEPLOYMENT_ID  AICORE_RESOURCE_GROUP
```

To create it by hand instead (if you are not using Kustomize):

```powershell
kubectl create secret generic sap-cra-secrets --namespace sap-cra --from-env-file=.env
```

---

## 3b. Governance brain grounding (optional)

The reviewer can ground its findings in the organization's **S/4HANA Public Cloud
clean-core governance brain** — an MCP server (`s4pc-mcp`) in the `s4pc` namespace.
Before calling AI Core, the app runs a deterministic pre-pass:

- **ABAP / RAP** → `abap_cloud_lint` + `check_object_release_state` on referenced objects
- **UI5 / CAP** → `search_released_apis` on referenced S/4HANA OData APIs

The verified facts are injected into the review prompt, so release-state / deprecated-API
findings become **CONFIRMED** instead of guessed. See
[scripts/brain-client.js](scripts/brain-client.js) + [scripts/brain-prepass.js](scripts/brain-prepass.js).

**Credentials** come from a `brain-access` Secret in `sap-cra` (created by the brain team)
with keys `BRAIN_MCP_URL` and `BRAIN_API_KEY`. [deployment.yaml](k8s/deployment.yaml) wires
them in with `optional: true` — **if the Secret is absent, the app runs normally and skips
the brain** (logs `brain-not-configured`). It is a pure enhancement, never a hard dependency.

> **Auth header gotcha:** in-cluster the brain is called with the API key in the
> **`x-api-key`** header, NOT `Authorization: Bearer`. The `s4pc` Istio mesh reserves the
> `Authorization` header for JWT validation, so a bearer key is rejected with
> *"Jwt is not in the form of Header.Payload.Signature"*. The client defaults to
> `x-api-key` (overridable via `BRAIN_AUTH_HEADER` / `BRAIN_AUTH_PREFIX`).

Verify it from inside the pod:

```powershell
kubectl exec -n sap-cra deploy/sap-cra -c server -- node -e "fetch('http://localhost:5757/api/health?brain=1').then(r=>r.json()).then(j=>console.log(JSON.stringify(j.brain)))"
# expect: {"configured":true,"ok":true,"sessionId":"..."}
```

At review time the pod logs `[review][brain] facts injected — lint=…, objects=…, apis=…`,
and the findings JSON carries `_brainUsed: true`.

---

## 3c. Review-audit logging to a shared HDI container (optional)

Each completed review is logged as a structured row (project, technologies, finding
counts, suggested approach, reviewer identity) into a **shared SAP HANA Cloud HDI
container** named **`growActive-tools-hdi`**. The container is intended to be COMMON
across future growActive tools — each tool deploys its own tables into it.

### Where things live (central-namespace model)

| Object | Namespace | Why |
|---|---|---|
| `ServiceInstance` + `ServiceBinding` `growactive-tools-hdi` | **`s4pc`** (central commons) | shared across tools; alongside the governance brain |
| Generated binding **Secret** `growactive-tools-hdi-binding` | **`s4pc`** | BTP writes the secret into the binding's namespace |
| **Copied** Secret `growactive-tools-hdi-binding` | **`sap-cra`** | the app + deploy Job mount it; a pod can only mount a Secret from its own namespace |
| `REVIEW_AUDIT` table + hdi-deploy Job | **`sap-cra`** | deploy Job runs next to the Kyma registry pull secret; connects to HANA over the network |

> **Why a copy?** A BTP `ServiceBinding` can only bind an instance in its own
> namespace, and the credentials Secret lands there too. So the instance lives
> centrally in `s4pc`, and the Secret is manually replicated into each consuming
> namespace. See [k8s/hana.yaml](k8s/hana.yaml) (NOT part of `kubectl apply -k .`).

### Prerequisites

- SAP HANA Cloud instance **running** in the subaccount, **mapped to the `s4pc`
  namespace** (HANA Cloud Central → instance → **Manage Configuration → Instance
  Mapping** → add the Kyma cluster ID + namespace `s4pc`). Without the mapping the
  instance fails with *"There is no database available … in namespace 's4pc'"*.
- `hdi-shared` plan entitled to the subaccount.

### Deploy steps

```powershell
# 1. Create the shared HDI instance + binding in the CENTRAL s4pc namespace
kubectl apply -f k8s/hana.yaml
kubectl get serviceinstance growactive-tools-hdi        -n s4pc -w   # READY true / Provisioned
kubectl get servicebinding  growactive-tools-hdi-binding -n s4pc     # READY true

# 2. Copy the generated binding Secret from s4pc -> sap-cra (needs jq)
kubectl get secret growactive-tools-hdi-binding -n s4pc -o json `
  | jq 'del(.metadata.namespace,.metadata.ownerReferences,.metadata.resourceVersion,.metadata.uid,.metadata.creationTimestamp,.metadata.managedFields,.metadata.annotations)' `
  | kubectl apply -n sap-cra -f -
kubectl get secret growactive-tools-hdi-binding -n sap-cra           # 8 keys incl. `credentials`

# 3. Build the deployer image (Kaniko, from GitHub) then deploy the REVIEW_AUDIT table
kubectl apply -f k8s/build/kaniko-db.yaml
kubectl -n sap-cra wait --for=condition=complete job/kaniko-build-db --timeout=10m
kubectl -n sap-cra delete job sap-cra-hdi-deploy --ignore-not-found
kubectl apply -f k8s/hdi-deploy-job.yaml
kubectl -n sap-cra wait --for=condition=complete job/sap-cra-hdi-deploy --timeout=10m
kubectl -n sap-cra logs job/sap-cra-hdi-deploy
```

The app ([deployment.yaml](k8s/deployment.yaml)) reads `HANA_CREDENTIALS` from the copied
Secret with `optional: true` — **if the Secret is absent the app runs normally and skips
audit logging** ([scripts/hana-logger.js](scripts/hana-logger.js) logs best-effort, never
blocks a review). It is a pure enhancement, never a hard dependency.

Verify logging:

```powershell
kubectl exec -n sap-cra deploy/sap-cra -c server -- node -e "fetch('http://localhost:5757/api/health').then(r=>r.json()).then(j=>console.log(JSON.stringify(j.hana)))"
# expect: {"configured":true}
```

After a review, the pod logs `[review][audit] logged` and a row appears in `REVIEW_AUDIT`.

---

## 3d. Malware scanning on upload (optional)

Every uploaded file — source, functional-design, and client-suggestions — is scanned
by the **SAP BTP Malware Scanning Service** (`malware-scanner` / `clamav`) **before**
it is written to disk. Infected files are rejected and never stored.
See [scripts/malware-client.js](scripts/malware-client.js) +
`receiveScanAndStore()` in [scripts/server.js](scripts/server.js).

- **API:** `POST {url}/scan`, HTTP Basic auth, body = raw file bytes
  (`application/octet-stream`); response `ScanResult.malwareDetected` (+ `finding`).
- **Malware found** → HTTP **422**, upload rejected, nothing written.
- **Scanner unreachable / errors** → **fail-closed** by default (HTTP **503**, upload
  blocked). Set `MALWARE_SCAN_REQUIRED=false` to **fail-open** (store with a warning).
- **Not configured** (no creds) → uploads are stored as before (scanning skipped).

**Credentials** come from a **Cloud Foundry service key** on the malware-scanner
instance (the subaccount's single `clamav` quota was already used by that CF
instance, so we reuse it rather than create a Kyma instance). Create the key in
BTP Cockpit → **Cloud Foundry → Space → Instances → malware-scanner → Service Keys**,
then add to the gitignored `.env` (flows into `sap-cra-secrets` via the kustomize
secretGenerator — no manifest change):

```bash
MALWARE_SCAN_URL=https://malware-scanner.cf.<region>.hana.ondemand.com
MALWARE_USERNAME=<service-key username>
MALWARE_PASSWORD=<service-key password>
# optional:
# MALWARE_SCAN_REQUIRED=false   # fail-open instead of fail-closed
# MALWARE_TIMEOUT_MS=60000      # scan request timeout
# UPLOAD_MAX_BYTES=104857600    # 100 MB hard cap on upload size
```

Apply + roll out so the pod picks up the new secret keys:

```powershell
kubectl apply -k .                         # regenerates sap-cra-secrets from .env
kubectl -n s4pc rollout restart deploy/sap-cra
```

Verify:

```powershell
kubectl -n s4pc exec deploy/sap-cra -c server -- node -e "fetch('http://localhost:5757/api/health').then(r=>r.json()).then(j=>console.log(JSON.stringify(j.malware)))"
# expect: {"configured":true,"failClosed":true}
```

Test with the harmless **EICAR** string (every scanner flags it) — a `PUT` to the
upload API should return **422** and leave nothing on disk, while a clean file returns 200.

---

## 4. Assign the Role Collection

The `Z_code_reviewer` role collection is created with the XSUAA instance
(from [`xs-security.json`](xs-security.json)). **Every reviewer — including you for
testing — must have it**, or the Approuter's scope check returns **403 after a
successful login**.

- BTP Cockpit → **Security → Users** → pick the user → **Role Collections** →
  **Assign Role Collection** → `Z_code_reviewer`.

After assigning, open the app in a **fresh/incognito window** so a new token
carries the `Reviewer` scope.

---

## 5. Create the Work Zone tile

The app is hosted in Kyma and reached by URL, so it does **not** appear under BTP
"HTML5 Applications." Work Zone links to it as an **external-URL tile**, built by
hand. The content chain (standard edition):

```
App  ->  Group  ->  Page  ->  Space  ->  Role (Everyone)  ->  Site (published)
```

Values used in this deployment:

| Object | Value |
|---|---|
| **App (tile)** | `SAP Code Reviewer` — URL `https://sap-cra.a0967b4.kyma.ondemand.com`, **open in New Window**; Semantic Object `SAPCodeReviewer`, Action `review`; icon `sap-icon://inspection` |
| **Group** | `Code Review Tools` |
| **Page** | `AI Tools` (a **section on the page** contains the group/app) |
| **Space** | contains the `AI Tools` page |
| **Role** | `Everyone` (for the first test) — must list the **App, the Group, and the Space** |
| **Site** | `Reviewer Launchpad` — **Set as Default**, then **Publish** |

Steps in Work Zone **Site Manager**:

1. Content Manager → **Create → App**: title, subtitle, icon, Navigation
   (Semantic Object + Action), and the external **URL** (open in new window).
2. Content Manager → **Create → Group** `Code Review Tools`; add the app to it.
3. Create a **Page** `AI Tools`; add a **section** that contains the group.
   *(A group in a Role alone is not enough — the Page needs the app/group placed
   in a section.)*
4. Open the **`Everyone` Role** → Edit → add the **App, the Group, and the Space**.
5. Site Directory → **Create Site** `Reviewer Launchpad` → **Set as Default** →
   **Publish**.

---

## 6. End-to-end verification

1. Open the Work Zone site; the **SAP Code Reviewer** tile appears.
2. Click it → new window → XSUAA login (silent SSO if already logged in) → the app
   UI loads.
3. Upload a small test project → **Review**. Watch the pod:

   ```powershell
   kubectl logs -n sap-cra deploy/sap-cra -c server -f
   # expect:
   #   [review] calling AI Core for project=...
   #   [review] wrote findings path=.../reports/...-findings.json
   #   ✓ Excel report written: reports/...-review.xlsx
   ```

---

## Common issues (and the real fixes used)

| Symptom | Cause | Fix |
|---|---|---|
| `kubectl` login → **Too many requests** | SAP SSO IdP (accounts.sap.com) rate-limited the OIDC login (429) | Wait 5–10 min, don't spam retries; if stuck, clear `%USERPROFILE%\.kube\cache\oidc-login` then `kubectl get ns` |
| `ImagePullBackOff` on `localhost:32137/...` | Image not built yet, module not `Ready`, pull secret missing, or the node port changed | Run the Kaniko jobs (§2b); check `kubectl get dockerregistry default -n docker-registry -o jsonpath='{.status.state}'` is `Ready`, that `dockerregistry-config` exists in `sap-cra`, and that the `image:` node port matches `.status.internalAccess.pullAddress` |
| Kaniko job fails on push (auth / TLS) | Wrong registry creds or TLS | The build job builds `config.json` from the `dockerregistry-config` `username`/`password` and pushes with `--insecure --skip-tls-verify`; check `kubectl -n sap-cra logs job/kaniko-build-app` |
| PVC stuck `Pending` | `WaitForFirstConsumer` | Expected — binds when the pod schedules |
| APIRule apply **denied** (v1beta1) | `gateway.kyma-project.io/v1beta1` removed from the cluster | Already migrated to **v2** in `k8s/apirule.yaml` |
| Tile → **"RBAC: access denied"** | `jwt` gateway expects a bearer token; a browser has none | Already fixed — the **Approuter** does interactive login; gateway is `noAuth` |
| Approuter — **"No UAA service found"** | `@sap/xsenv` ignores `VCAP_SERVICES` inside a pod | Already fixed — binding Secret mounted + `SERVICE_BINDING_ROOT=/bindings` |
| **503 "no healthy upstream"** | `httpGet` readiness probe hits the auth gate → `NotReady` | Already fixed — Approuter uses `tcpSocket` probes |
| **ERR_TOO_MANY_REDIRECTS** | `xs-app.json` `welcomeFile:"/"` self-redirect loop | Already fixed — no `welcomeFile`; config via the `approuter-xsapp` ConfigMap |
| **403 after a successful login** | User lacks `Z_code_reviewer` | Assign it (§4); re-login in a fresh window |
| Empty Work Zone launchpad | App/Group/Space not all in the user's Role | Add all three to `Everyone`; Page has a section with the group; **publish** |
| `POST /api/review` → **504** | A review runs minutes; proxy ~15s default | Already fixed — APIRule `timeout: 900` + Approuter destination `"timeout":900000` |
| Brain call → **401 "Jwt is not in the form of Header.Payload.Signature"** | `s4pc` Istio mesh validates the `Authorization` header as a JWT; an opaque API key fails | Send the key in **`x-api-key`** instead (client default). `Authorization: Bearer` only works via port-forward (bypasses the mesh) |
| Logs show `brain-not-configured` / `no-sap-objects` | `brain-access` Secret absent, or the project has no ABAP objects / SAP OData API refs | Expected & safe — the review proceeds without the brain. Add the Secret, or review a project that references SAP objects/APIs |

---

## Upgrades

```powershell
# 1. Change code, push to GitHub (code only)
git push origin btp-deploy

# 2. Rebuild in-cluster (Jobs are immutable, so delete + re-apply)
kubectl -n sap-cra delete job kaniko-build-app --ignore-not-found
kubectl apply -f k8s/build/kaniko-app.yaml
kubectl -n sap-cra wait --for=condition=complete job/kaniko-build-app --timeout=15m

# 3. Roll the Deployment (imagePullPolicy: Always re-pulls the rebuilt :v1)
kubectl rollout restart -n sap-cra deploy/sap-cra
kubectl rollout status  -n sap-cra deploy/sap-cra
```

(Same three steps with `kaniko-build-approuter` / `deploy/sap-cra-approuter` for
the Approuter.)

**Change routing/auth** (`xs-app.json`) **without an image rebuild** — Kustomize
regenerates the ConfigMap from the file:

```powershell
# edit approuter/xs-app.json, then:
kubectl apply -k .
kubectl rollout restart deploy/sap-cra-approuter -n sap-cra
```

No Work Zone changes are needed on an upgrade — the tile URL stays the same.

---

## Teardown

```powershell
kubectl delete -k .
```

Then in BTP Cockpit: delete the Work Zone tile and the role-collection assignments.
(The XSUAA instance/binding are removed by `delete -k .` because they are declared
in `xsuaa.yaml`.)

---

## Appendix — manual per-file sequence (reference)

`kubectl apply -k .` is preferred. If you need to apply resources individually
(debugging, partial rollout), the order is:

```powershell
kubectl apply -f k8s/namespace.yaml
kubectl apply -f k8s/xsuaa.yaml                 # wait: serviceinstance + servicebinding READY
kubectl create secret generic sap-cra-secrets -n sap-cra --from-env-file=.env
kubectl create configmap approuter-xsapp -n sap-cra `
  --from-file=xs-app.json=approuter/xs-app.json --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -f k8s/pvc.yaml
kubectl apply -f k8s/deployment.yaml -f k8s/service.yaml
kubectl apply -f k8s/approuter.yaml
kubectl apply -f k8s/apirule.yaml
```

## Resolved values (this deployment)

| Item | Value |
|---|---|
| Namespace | `sap-cra` |
| App URL | `https://sap-cra.a0967b4.kyma.ondemand.com` |
| XSUAA URL | `https://public-cloud-catalyst-qrnm7uet.authentication.eu10.hana.ondemand.com` |
| Scope | `sap-cra!t805220.Reviewer` |
| Role collection | `Z_code_reviewer` |
| Registry (push, in-cluster) | `dockerregistry.docker-registry.svc.cluster.local:5000` |
| Registry (pull, node port) | `localhost:32137` (cluster-specific) |
| App image | `localhost:32137/sap-cra:v1` |
| Approuter image | `localhost:32137/sap-cra-approuter:v1` |
