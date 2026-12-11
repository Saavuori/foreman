# Foreman phase 4 — Azure Container Apps, with sign-in and a view-only mode

> Drafted 2026-12-11. Slices A–E are built; nothing has been deployed to a real subscription yet.
> Where the build differs from the design below, §10 says so and wins. Operating guide:
> [docs/azure.md](docs/azure.md).

## 1. Goal

- Foreman runs in the platform team's Azure subscription at an HTTPS address, not on a laptop.
- Only people signed in with the company's Entra ID reach it at all.
- Signed-in people get one of two roles:
  - **Viewer**: sees the Board, Work, Runs, Town, Insights and so on, live. Changes nothing.
  - **Editor**: everything a person can do today, including deciding approvals.
- The audit log names the real person (`user:jane@contoso.com`), not `user:local`.
- MCP clients and webhooks keep working.
- Running it locally (`npm start`, `npm run demo`, `npm run dev`) stays exactly as it is.

## 2. Decisions

| Question | Decision | Why |
|---|---|---|
| Where it runs | **Azure Container Apps**, one container, **exactly one replica** (min = max = 1), single-revision mode | Foreman keeps its state in-process: the engine, scheduler, SSE bus and one SQLite connection. Two replicas would run every job twice. Container Apps gives managed TLS, built-in Entra sign-in, Key Vault references and a managed identity without a VM to patch |
| Sign-in | Container Apps **built-in authentication ("Easy Auth")** with Microsoft Entra ID | Login, logout, token validation and cookies are done by the platform; Foreman writes no OAuth code. Container Apps injects `X-MS-CLIENT-PRINCIPAL*` headers that outside requests cannot set |
| Roles | Two **Entra app roles** on Foreman's app registration: `Foreman.Viewer`, `Foreman.Editor`. Assign them to Entra groups. Enable "Assignment required" so unassigned people cannot sign in at all | Role membership is managed in Entra by the platform team, not in Foreman. No user table to keep in sync |
| Where permission is enforced | **One place: `Registry.invoke`**. A capability call by an actor without edit rights is refused unless the capability is viewable | Every feature is a capability (the one architectural rule), so the check covers HTTP, MCP and the UI at once. The UI only hides buttons; the server is the authority |
| Database | SQLite stays, on an **Azure Files** share, with journal mode switchable to `DELETE` | WAL needs shared memory and does not work on a network file system. One process, one connection, so the rollback journal is safe. Moving to Postgres is out of scope |
| Secrets | `FOREMAN_SECRET_KEY` and the MCP tokens are Container Apps secrets that reference **Key Vault**, read through the app's managed identity | The vault key must never sit in the file share next to the database it protects |

If SQLite on Azure Files proves too slow under real load, the fallback is a small Linux VM with a
Premium SSD (WAL works there) and `oauth2-proxy` for sign-in; §4–§6 are unchanged apart from
which headers carry the principal. Not planned unless measured.

## 3. Azure Container Apps design

### 3.1 Resources

```
Resource group  rg-foreman-<env>                          (env = test, prod)
├── Log Analytics workspace  log-foreman
├── Container Apps environment  cae-foreman              Consumption workload profile
│   ├── Storage definition  foreman-data  → Azure Files share (SMB, managed identity auth)
│   ├── Container app  foreman                           the server (§3.2)
│   └── Container Apps job  foreman-backup               nightly database backup (§3.7)
├── Storage account  stforeman<suffix>                   Standard LRS (ZRS in prod if the region has it)
│   ├── File share  foreman-data   (classic share; 100 GiB quota is plenty)
│   └── Blob container  backups    lifecycle rule: delete after 30 days
├── Key Vault  kv-foreman-<suffix>                       RBAC mode, soft delete + purge protection
│   └── Secrets  foreman-secret-key, foreman-mcp-token, foreman-mcp-view-token
├── Container registry  crforeman<suffix>                Basic SKU, admin user off
└── User-assigned identity  id-foreman                   AcrPull on the registry,
                                                         Key Vault Secrets User on the vault,
                                                         Storage Blob Data Contributor on "backups"
Environment identity (system-assigned on cae-foreman):   Storage File Data SMB MI Admin on the account
Entra ID
└── App registration  "Foreman (<env>)"                   §3.4
```

One resource group per environment, so a test instance can be torn down whole. Everything is
in `deploy/azure/main.bicep` with `test.bicepparam` and `prod.bicepparam`; the Entra app
registration is the one part done by hand or by script (§3.4), because Bicep's Graph support
needs rights a deployment pipeline should not hold.

### 3.2 The container app

| Setting | Value | Why |
|---|---|---|
| Revision mode | **Single** | Two live revisions would be two Foremans |
| Scale | `minReplicas: 1`, `maxReplicas: 1`, no scale rules | One process owns the scheduler, engine and SQLite. Never zero either: Foreman polls Jira and runs schedules with nobody watching |
| CPU / memory | 1 vCPU / 2 GiB to start | The Copilot CLI is a separate native process per run; raise with `FOREMAN_CONCURRENCY` |
| Ingress | External, target port 4517, transport auto (HTTP/1.1 needed for SSE), `allowInsecure: false` | HTTPS only, which built-in auth requires |
| Session affinity | Not needed | One replica |
| Termination grace | 60 s | Lets `SIGTERM` close the app and the engine cleanly (`main.ts` already handles it) |
| Probes | Startup + liveness on `GET /healthz` (new, §3.9); readiness the same | The UI's `/` is behind sign-in; probes come from inside the environment, but a dedicated route is clearer and cheap |
| Identity | `id-foreman` (user-assigned) | Pulls the image, reads Key Vault, writes backups |
| Volumes | `foreman-data` (AzureFile, `mountOptions: "nobrl,mfsymlinks,cache=strict"`) → `/data`; an `EmptyDir` → `/work` | Database on the share; Copilot workspaces on local scratch (§3.5) |
| Image | `crforeman<suffix>.azurecr.io/foreman:<git sha>` | Immutable tag per deploy, so a rollback is redeploying an older sha |

**Deploys mean a restart.** A new revision in single mode starts the new replica and then stops
the old; for a few seconds both exist. Both opening the same SQLite file with `nobrl` (no
byte-range locks) is the one real hazard in this design. Mitigations, both in slice D:

1. Foreman takes an **exclusive lock file** (`/data/foreman.lock`, created with `O_EXCL`,
   holding the revision name and a heartbeat timestamp refreshed every 10 s). A second process
   that finds a fresh lock waits, retrying, until the old one's heartbeat stops (≤ 30 s), and
   only then opens the database. A stale lock (heartbeat older than 30 s) is taken over.
2. The deploy pipeline accepts this short gap: Foreman is down for up to ~30 s per deploy.
   Runs in flight when the old process stops follow the engine's existing restart behaviour.

### 3.3 Paths and sign-in

`authConfigs/current` on the container app:

```bicep
resource auth 'Microsoft.App/containerApps/authConfigs@2025-01-01' = {
  parent: app
  name: 'current'
  properties: {
    platform: { enabled: true }
    globalValidation: {
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureactivedirectory'
      excludedPaths: [ '/hooks/*', '/mcp', '/healthz' ]
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          openIdIssuer: 'https://login.microsoftonline.com/${tenantId}/v2.0'
          clientId: entraClientId
          clientSecretSettingName: 'microsoft-provider-authentication-secret'
        }
        validation: { allowedAudiences: [ 'api://${entraClientId}' ] }
      }
    }
    login: { tokenStore: { enabled: false } }   // Foreman needs claims, not the user's tokens
    httpSettings: { requireHttps: true }
  }
}
```

| Path | Sign-in | What protects it |
|---|---|---|
| `/`, `/assets/*`, `/api/*` | Required (redirect to Entra) | Easy Auth cookie; role check in Foreman (§4) |
| `/hooks/*` | Excluded | The secret in the path, as today |
| `/mcp` | Excluded | `FOREMAN_TOKEN` (editor) or `FOREMAN_VIEW_TOKEN` (viewer), §4.4 |
| `/healthz` | Excluded | Returns only `{ ok: true }` |
| `/mock/*` | Required | And switched off with `FOREMAN_MOCKS=0` once real services are set up |
| `/.auth/*` | Handled by the platform | Sign-in, sign-out, `/.auth/me` |

**A browser API call after the cookie expires** gets a redirect to `login.microsoftonline.com`,
which `fetch` cannot follow (CORS), so it fails as a network error, not a 401. The UI treats a
failed `rpc` with no response as "session expired" and offers a reload, which signs in again.
Session length is Entra's; the default cookie lifetime is 8 hours.

### 3.4 Entra app registration (once per environment)

Done with a short script in `deploy/azure/entra.ps1` (PowerShell, the maintainer's shell) using
`az ad app`, or by hand in the portal:

1. Register "Foreman (<env>)", single tenant. Redirect URI (Web):
   `https://<app fqdn>/.auth/login/aad/callback`. Enable ID tokens.
2. Expose an API: Application ID URI `api://<client id>`.
3. App roles (allowed member types: Users/Groups): `Foreman.Viewer`, `Foreman.Editor`.
   Later, for applications: `Foreman.Mcp.Viewer`, `Foreman.Mcp.Editor` (§4.4 phase 2).
4. Add a client secret; store it as the container app secret
   `microsoft-provider-authentication-secret` (a Key Vault reference like the others).
   Rotate yearly; the script prints the expiry.
5. Enterprise application → Properties → **Assignment required = Yes**. Assign the groups, for
   example `PP-Platform-Foreman-Editors` → Editor and `PP-Platform-Foreman-Viewers` → Viewer.
   Someone in neither group cannot sign in at all.
6. The `roles` claim arrives in the ID token, and Easy Auth passes it on in
   `X-MS-CLIENT-PRINCIPAL`. Nested groups are not expanded for app-role assignment, so assign
   the groups people are direct members of.

### 3.5 Storage

- **Share layout:** `/data/foreman.db` (+ `-journal` while writing), `/data/foreman.lock`,
  `/data/backup/` (local copies before upload). `vault.key` is never created there because
  `FOREMAN_SECRET_KEY` is set.
- **Journal mode:** new `FOREMAN_SQLITE_JOURNAL=delete`. WAL relies on shared memory, which SMB
  does not provide.
- **`nobrl`:** SMB byte-range locks are the usual cause of `database is locked` with SQLite on
  Azure Files. Disabling them is safe only with one process, which the lock file guarantees.
- **Mount auth:** managed identity on the environment (preview) if the subscription allows
  previews; otherwise the storage account key in the storage definition. Decide in §8.
- **Copilot workspaces** (`copilot-home`, run workspaces) go to `/work`, an `EmptyDir` on the
  replica, via new `FOREMAN_WORK_DIR`. They are many small files, slow on SMB, and re-creatable.
  Lost on restart, which matches how a run is restarted anyway.

### 3.6 Secrets

All Container Apps secrets are **Key Vault references** read with `id-foreman`; no secret value
is in Bicep, parameters or the pipeline.

| Container Apps secret | Key Vault secret | Used as |
|---|---|---|
| `secret-key` | `foreman-secret-key` | `FOREMAN_SECRET_KEY` — the vault passphrase. Generate 32 random bytes once; **losing it loses every stored secret**, so purge protection stays on |
| `mcp-token` | `foreman-mcp-token` | `FOREMAN_TOKEN` |
| `mcp-view-token` | `foreman-mcp-view-token` | `FOREMAN_VIEW_TOKEN` |
| `microsoft-provider-authentication-secret` | `foreman-entra-client-secret` | Easy Auth |
| `github-token` (optional) | `foreman-github-token` | `FOREMAN_GITHUB_TOKEN`, only if the Copilot runtime is used |

Container Apps picks up a new Key Vault version on its next secret refresh (about 30 minutes) or
at once on a restart; rotate, then restart the revision.

### 3.7 Backups and restore

- **Job `foreman-backup`**, scheduled (`0 2 * * *` UTC), same image, mounts the same share,
  command `npx tsx deploy/backup.ts`. It does
  `VACUUM INTO '/data/backup/foreman-<stamp>.db'` (a consistent copy even while the app writes,
  since SQLite takes a read transaction), uploads it to the `backups` container with the
  identity, and deletes the local copy. Blob lifecycle keeps 30 days.
- **Azure Files share snapshots** daily as a second layer (Azure Backup for file shares, or a
  snapshot policy).
- **Restore:** scale the app to 0 (`az containerapp update --min-replicas 0 --max-replicas 0`),
  download the backup over `/data/foreman.db`, remove `foreman.lock`, scale back to 1. Practise
  it once on the test environment and write the steps in `docs/azure-runbook.md`.

### 3.8 Network

- **Default (public):** environment without a VNet, external ingress. Sign-in protects the UI;
  `/hooks/*` must be public for Jira Cloud webhooks anyway.
- **Optional IP restriction:** ingress `ipSecurityRestrictions` allowing the company's egress
  ranges plus [Atlassian's published IP ranges](https://ip-ranges.atlassian.com/) for the
  webhook. Cheap extra defence; maintain the Atlassian list.
- **Internal only:** a VNet-integrated environment with internal ingress and a private DNS
  zone, if Foreman must not be on the internet. Then Jira Cloud cannot call the webhook and
  Foreman falls back to polling (already supported). Needs a workload-profiles environment and
  the network team.
- **Outbound** goes to Jira, `api.powerplatform.com`, Dataverse (`*.crm*.dynamics.com`), Power
  Automate flow URLs, `login.microsoftonline.com`, GitHub (Copilot). If the subscription forces
  egress through a firewall, those hosts must be allowed.

### 3.9 Code changes this needs (slice D)

| Change | Where |
|---|---|
| `Dockerfile` (Node 22 bookworm-slim, `npm ci`, `npm run build`, non-root user, `CMD npm start` equivalent without the first-build step) and `.dockerignore` | root |
| `GET /healthz` → `{ ok: true }` without touching the database; unauthenticated, noted in a comment | `apps/server/src/app.ts` |
| `FOREMAN_SQLITE_JOURNAL` (`wal` default) | `main.ts` → `store.ts` |
| `FOREMAN_WORK_DIR` for Copilot home and workspaces (default: under the data dir, as now) | `main.ts` → runtime-copilot |
| `FOREMAN_MOCKS=0` skips registering `/mock/*` and refuses mock Jira as the configured site | `main.ts` → `app.ts` |
| Single-instance lock file with heartbeat | `main.ts` (before `buildApp`) |
| `deploy/backup.ts` | new |
| Check the Copilot SDK's **linux-x64** native package installs from the lock file produced on Windows; if `npm ci` skips it, add it as an explicit optional dependency | `packages/runtime-copilot` |

### 3.10 Deploy pipeline

`.github/workflows/deploy-azure.yml`, run on push to `main` (test) and by hand with approval
(prod, a GitHub environment with required reviewers):

1. `npm ci`, `npm run typecheck`, `npm run build`, `npm test`.
2. `azure/login` with **OIDC** (a federated credential on a deployment identity; no stored
   Azure secret). That identity has Contributor on the resource group and AcrPush only.
3. `az acr build` (or docker build + push) → `foreman:<sha>`.
4. `az deployment group create -f deploy/azure/main.bicep -p <env>.bicepparam image=<sha>`.
5. Wait for the revision to be healthy (`az containerapp revision show … --query properties.healthState`),
   then curl `/healthz` through ingress.

Rollback: re-run the workflow for an older sha.

### 3.11 Cost (rough, to check in the Azure pricing calculator for your region)

| Item | Approx. per month |
|---|---|
| Container app, 1 vCPU / 2 GiB always on (consumption; little of it qualifies as idle because of polling and SSE) | €60–80 |
| Backup job, a minute a night | < €1 |
| Azure Files 100 GiB quota, transaction-optimised, low use | €5–10 |
| Blob backups, Key Vault, Container Registry Basic, Log Analytics (low volume) | €10–20 |
| **Total** | **≈ €80–110** |

## 4. Authentication and authorisation in Foreman

### 4.1 Who is calling: the principal

New `apps/server/src/auth.ts` with one function, `principalOf(req)` →
`{ actor: Actor, canEdit: boolean } | undefined`, chosen by `FOREMAN_AUTH`:

| `FOREMAN_AUTH` | How the principal is found | Default when |
|---|---|---|
| `none` | Everyone is `user:local`, editor. Today's behaviour | Loopback host, no token |
| `token` | `Authorization: Bearer` equals `FOREMAN_TOKEN` → editor; equals `FOREMAN_VIEW_TOKEN` → viewer; else 401. Constant-time, as now | A token is set |
| `easyauth` | Decode `X-MS-CLIENT-PRINCIPAL` (base64 JSON, `claims[]`). Name from `X-MS-CLIENT-PRINCIPAL-NAME` (or the `preferred_username` claim), object id from `X-MS-CLIENT-PRINCIPAL-ID`. Editor if a `roles` claim is `Foreman.Editor`; viewer if `Foreman.Viewer`; otherwise 403. A request carrying a valid bearer token still works as in `token` (MCP) | Set explicitly |

The `onRequest` hook in `app.ts` calls it for `/api/*` and `/mcp` and stores the result on the
request. `/api/rpc` and `/mcp` take the actor from there instead of hard-coding `user:local`.

**Safety.** The `X-MS-*` headers are trustworthy only behind Easy Auth, which strips any copy a
client sends. So `easyauth` is never inferred: it must be set explicitly, and `main.ts` logs a
loud warning that the port must not be reachable except through Container Apps ingress. Safety
property 1 becomes: *the server refuses a non-loopback host unless `FOREMAN_TOKEN` is set or
`FOREMAN_AUTH=easyauth`*. Update the root `AGENTS.md` list.

### 4.2 The actor

`Actor` gains an optional `canEdit` (default true so every internal caller — triggers, the
system, Teams decisions that already went through `approvers` — keeps working):

```ts
export interface Actor { kind: …; id: string; canEdit?: boolean }
```

Browser users become `{ kind: "user", id: "jane@contoso.com · <object id>", canEdit }`, so the
audit log says who did what. The object id matters because names change.

### 4.3 The check, in one place

In `Registry.invoke`, before the handler:

```ts
if (actor.canEdit === false && !viewable(cap))
    throw new CapabilityError(`You have view-only access. Ask a Foreman editor to ${cap.title.toLowerCase()}.`, "forbidden");
```

- New error code `forbidden` → HTTP **403** in `app.ts`'s `STATUS` map, and an MCP tool error.
- Refused calls are written to the audit log (`ok: false`) like other failures, so attempts show.
- `viewable(cap)` is `cap.readOnly && !cap.editorOnly`.

`readOnly` today means "does not change state", which is not quite "safe for a viewer". Add a
capability flag **`editorOnly: true`** for read-only capabilities a viewer must not call, and set
it on:

| Capability | Why viewers must not call it |
|---|---|
| `jira.webhook` | Returns the webhook address, which contains its secret |
| `jira.test`, `powerplatform.test`, `routing.test`, `connections.test` (if read-only) | Call outside services with Foreman's credentials |
| `mockflows.list`, `mockteams.messages` | Show what agents sent, including inputs; practice only |
| `secrets.list` | Names and descriptions only, but the platform team may prefer to hide them — decide (§8) |
| `runs.wait` | Holds a request open; harmless, but no viewer use |

Review every `readOnly: true` capability once while doing this (52 today) and record the
decision next to the flag. `registry.describe()` adds `viewable` to each descriptor, and
`capabilities.search` / MCP `tools/list` stay unfiltered (a test asserts the MCP list equals the
capability list); a viewer simply gets 403 on the ones they cannot call. Mark them in the tool
description ("Editors only.") so an MCP model does not keep trying.

The SSE stream `/api/stream` is fine for viewers: it carries ids, never payloads.

### 4.4 MCP clients and the stdio bridge

- **Phase 1:** two static tokens. `FOREMAN_TOKEN` (editor) and `FOREMAN_VIEW_TOKEN` (viewer), both
  in Key Vault. Actor `mcp:<client>` with `canEdit` from the token. `/mcp` is excluded from Easy
  Auth so these tokens reach Foreman. The stdio bridge (`mcp-stdio.ts`) calls `/api/rpc`, which
  stays behind Easy Auth, so it cannot reach the Azure instance. Remote MCP clients connect to
  `/mcp` directly (all current clients support Streamable HTTP); the bridge stays for local use.
- **Phase 2 (optional):** Entra tokens for MCP. App roles `Foreman.Mcp.Viewer` / `.Editor`
  assignable to applications; a client gets a token with client credentials, Easy Auth validates
  it, and the `roles` claim decides as for people. Removes the shared static tokens. Only worth
  it once there is more than one MCP client.

### 4.5 Approvals

`approvals.decide` is not read-only, so only editors can decide in the UI. That is the
intended default. If the team wants a "can approve but not configure" person later, add a third
role `Foreman.Approver` and a capability flag `approverAllowed`; the check in §4.3 extends
naturally. Teams decisions are unchanged: they come from Foreman's own flow requests and are
narrowed by `approvers`.

## 5. Storage

Covered in §3.5 (share, journal mode, lock file, workspaces) and §3.7 (backups).

## 6. The web UI

- New read-only capability **`system.whoami`** → `{ name, objectId, canEdit, auth: "none" | "token" | "easyauth" }`. Viewable by everyone.
- `App.tsx` loads it once into a context; `useCanEdit()` hook.
- **Header:** the person's name and a "Sign out" link to `/.auth/logout` when `auth` is
  `easyauth`. A **"View only"** badge for viewers.
- **Hiding edit controls.** The UI already has the capability list from `/api/capabilities`
  (`viewable` per capability). Two layers:
  1. In `api.ts`, `rpc()` refuses client-side to call a non-viewable capability for a viewer and
     shows one toast ("You have view-only access") — a net for anything missed.
  2. Per page, hide or disable the controls that call editing capabilities: New agent, Save,
     Delete, Run now, Approve/Deny, routing and Jira settings, Secrets, Connections,
     Notifications, Power Platform settings, the Get-started checklist actions. Disabled
     buttons get a tooltip "Editors only"; whole settings forms render read-only.
  Put every `useCanEdit()` call above early returns (React error 310).
- `TokenPrompt` stays for `token` mode and never shows in `easyauth` mode (a 401 there means the
  session expired: reload to sign in again; a 403 means view-only).
- Pages a viewer has no use for (Secrets, Connections) can be hidden from the nav.

## 7. Build order

Each slice ends with `npm run typecheck`, `npm run build` and `npm test` passing.

| Slice | What | Tests |
|---|---|---|
| **A. Roles in core** | `Actor.canEdit`, `editorOnly` flag set on the capabilities in §4.3, `forbidden` code, check in `Registry.invoke`, `viewable` in `describe()`, `system.whoami` | Core test: a viewer actor can call every viewable capability and is refused every other one with `forbidden`; refused calls are audited |
| **B. Principals in the server** | `auth.ts`, `FOREMAN_AUTH`, `FOREMAN_VIEW_TOKEN`, 403 mapping, actor from the principal for `/api/rpc` and `/mcp`, updated host check in `main.ts` | Server test: viewer token gets 200 on `work.list`, 403 on `agents.create`, over HTTP and MCP; a forged `X-MS-CLIENT-PRINCIPAL` is ignored unless `FOREMAN_AUTH=easyauth`; with it, roles map correctly and the audit actor is the person |
| **C. View-only UI** | `whoami` context, badge, sign-out, `rpc()` net, per-page controls | Look at every page as a viewer against `npm run demo` with `FOREMAN_VIEW_TOKEN` |
| **D. Container** | Everything in §3.9: `Dockerfile`, `/healthz`, `FOREMAN_SQLITE_JOURNAL`, `FOREMAN_WORK_DIR`, `FOREMAN_MOCKS`, the single-instance lock, `deploy/backup.ts`, linux-x64 Copilot binary | Build and run the image locally with a mounted folder; start a second container on the same folder and check it waits for the lock; demo mode in the container |
| **E. Azure** | `deploy/azure/main.bicep` + `test`/`prod` parameter files, `entra.ps1`, `.github/workflows/deploy-azure.yml`, backup job, `docs/azure-runbook.md` | Deploy to `rg-foreman-test`; sign in as a viewer and as an editor; someone with no role is refused at sign-in; Jira webhook from outside reaches `/hooks/jira/…`; an MCP client connects with each token; a deploy restarts cleanly; a backup restores |

Docs to update as slices land: root `AGENTS.md` (safety property 1, a new row for deployment),
`apps/server/AGENTS.md` (Authentication, Actors, Environment), `README.md`.

## 8. Open questions for the platform team

1. **Custom domain** (`foreman.contoso.com`) or the default Container Apps address?
2. **Network:** public ingress with Entra sign-in, or internal only (VNet + private endpoint)?
   Jira Cloud webhooks need a public `/hooks/*`; Jira Data Center inside the network does not.
3. Should viewers see **secret names** and **connection/channel names**? (Values are never shown
   to anyone.)
4. Should viewers see the **audit log** (it contains capability inputs, redacted)?
5. Is a separate **Approver** role needed now, or are approvers always editors?
6. Outbound: does the subscription force egress through a firewall that must allow Jira, the
   Power Platform API, Dataverse and Power Automate hosts?
7. May the Container Apps environment use **managed identity for the Azure Files mount**
   (preview), or must it use the storage account key?
8. Which **region**, and is zone redundancy wanted (it needs a VNet environment)?
9. Who may run the **prod deploy** (GitHub environment reviewers), and who holds the Entra
   rights to create the app registration?

## 9. Not covered, and honesty notes

- Nothing in this plan has been deployed. Easy Auth header shapes follow Microsoft's
  documentation and will be tested only with forged headers locally until a real deployment.
- SQLite on Azure Files with a rollback journal is workable for one process with modest load;
  it is not fast. If that bites, a VM with a local disk or Postgres is the next step.
- Horizontal scaling is not possible without moving the engine's scheduling and the event bus
  out of process. One replica is a deliberate limit, not an oversight.

## 10. Status (2026-12-11)

All five slices are built. `npm run typecheck`, `npm run build` and `npm test` pass; the image
builds and runs; `deploy/azure/main.bicep` compiles with the Bicep CLI (0.49) without warnings.

| Slice | Built | Checked by |
|---|---|---|
| A. Roles in core | `Actor.canEdit`, `isViewer`, `editorOnly`, `forbidden`, the check in `Registry.invoke`, `viewable` in `describe()`, `system.whoami` | `core.test.ts` "view-only access": every non-viewable capability refused and audited; webhook secrets hidden |
| B. Principals | `apps/server/src/auth.ts`, `FOREMAN_AUTH`, `FOREMAN_VIEW_TOKEN`, 403, person as actor, `/healthz`, `FOREMAN_MOCKS` | `server.test.ts`: view token over HTTP and MCP; forged headers ignored in token mode; `easyauth` roles, 401 with `signIn`, 403 without a role, audit names the person |
| C. View-only UI | `useAccess`, "View only" badge, name and Sign out, `data-edit` / `data-settings`, sign-in redirect on 401 | Looked at as viewer and editor against `npm run demo` with `FOREMAN_AUTH=easyauth` and forged headers |
| D. Container | `Dockerfile`, `.dockerignore`, `FOREMAN_SQLITE_JOURNAL`, `FOREMAN_WORK_DIR`, `lock.ts`, `backup.ts` | Two containers on one folder: an equal release waits, a newer one takes over in ~17 s and the old one stops; backups tested; Copilot's linux-x64 binary installs from the lock file |
| E. Azure | `deploy/azure/main.bicep`, `test`/`prod.bicepparam`, `entra.ps1`, `.github/workflows/deploy-azure.yml`, `docs/azure.md` | Bicep compiles. **`entra.ps1` and the workflow have not been run** (no PowerShell, Azure CLI or tenant here) |

**Where the build differs from the design above:**

- **Sign-in allows anonymous requests (§3.3).** The platform signs people in and passes who they
  are, but Foreman decides: `/api` and `/mcp` with neither a person nor a token get a 401 carrying
  the sign-in address, which the UI follows. No `excludedPaths` (their wildcard matching is not
  documented), and an expired session is a clean 401 instead of a redirect `fetch` cannot follow.
  The static UI files are public; they hold no data.
- **Deploys hand over, they do not wait (§3.2).** In single-revision mode the old revision stops
  only after the new one is ready, so waiting for it would never end. Each deploy sets
  `FOREMAN_RELEASE`; a newer release takes the lock over, the old process sees that on its next
  heartbeat and exits, and the new one opens the database 15 s after taking over.
- **Backups run inside Foreman (§3.7)**, not as a Container Apps job: with `nobrl`, another
  process copying the file while Foreman writes could get a torn copy. `VACUUM INTO` on Foreman's
  own connection, nightly, uploaded with the managed identity. No share snapshot policy in the
  template; the share keeps deleted files 14 days.
- **Azure Files is mounted with the storage account key**, not managed identity (preview); open
  question 7 stands.
- **Which read-only capabilities are editor-only (§4.3):** `jira.test`, `powerplatform.test`,
  `runs.wait`. `connections.test` is not read-only, so it was already refused. Viewers may call
  `secrets.list` (names only), `mockflows.list`, `mockteams.messages` and `audit.list`; open
  questions 3 and 4 can still narrow that. `triggers.list` and `jira.webhook` stay viewable but
  leave the secret out for viewers.
- **The deploy workflow is manual** (workflow_dispatch) so it does not fail on pushes before Azure
  is set up; docs/azure.md says how to add deploy-on-push for test.
- **Viewers cannot mark notifications read**: `notify.mark_read` changes state. Acceptable for now.
- **Mobile:** the nav footer with the "View only" badge is hidden on narrow screens, as it was.
