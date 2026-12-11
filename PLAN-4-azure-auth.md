# Foreman phase 4 — running in Azure, with sign-in and a view-only mode

> Drafted 2026-12-11. Nothing here is built yet. Builds on the server and capability registry
> (`apps/server/AGENTS.md`, `packages/core/src/registry.ts`).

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

### Alternative considered: a small VM

A B2s/B2ms Linux VM with a Premium SSD, Foreman under systemd, Caddy or nginx in front, and
`oauth2-proxy` for Entra sign-in. Better for SQLite (a real disk, WAL works) and for the Copilot
runtime's workspaces, but someone patches the OS and runs the proxy. Choose it if Azure Files
proves too slow under real load. Everything in §4–§6 is the same on a VM except that the
principal comes from `oauth2-proxy`'s headers instead of Easy Auth's (§4.2 keeps that one
function swappable).

## 3. Azure layout

```
Resource group  rg-foreman
├── Container Apps environment  cae-foreman        (Log Analytics workspace attached)
│   └── Container app  foreman                      1 replica, 1 vCPU / 2 GiB, ingress external, HTTPS only
│        ├── Authentication: Entra ID, "Require authentication", excluded paths (§3.2)
│        ├── Volume: Azure Files share "foreman-data" → /data
│        └── Secrets → Key Vault: foreman-secret-key, foreman-mcp-token, foreman-mcp-view-token
├── Storage account  stforeman…   (file share foreman-data, + blob container for backups)
├── Key Vault  kv-foreman
├── Container registry  crforeman  (or GitHub Container Registry)
└── User-assigned managed identity  id-foreman  (AcrPull, Key Vault Secrets User)
Entra ID
└── App registration "Foreman"  — redirect URI https://<app>/.auth/login/aad/callback
     ├── App roles Foreman.Viewer, Foreman.Editor   (+ Foreman.Mcp.* for clients, later)
     └── Enterprise app: "Assignment required" = yes; groups assigned to roles
```

Infrastructure as Bicep in a new `deploy/azure/` folder (`main.bicep` + a parameters file), so
the platform team can recreate it. A GitHub Actions workflow builds the image, pushes it, and
updates the container app (OIDC federated credential, no stored Azure secret).

### 3.1 Container image

New `Dockerfile` at the root:

- `node:22-bookworm-slim` (Node ≥ 22.13 for `node:sqlite`), `npm ci` on Linux so the Copilot SDK
  pulls its **linux-x64** native binary (the maintainer's lock was produced on Windows; check the
  optional dependency resolves), `npm run build` for the web app, `tsx` stays as the runner.
- Runs as a non-root user. `FOREMAN_HOST=0.0.0.0`, `FOREMAN_DATA_DIR=/data`.
- A `.dockerignore` excluding `data/`, `spike/`, `node_modules`, `apps/web/dist`.

### 3.2 Paths that skip sign-in

Easy Auth "Require authentication" with `globalValidation.excludedPaths`:

| Path | Why excluded | What protects it instead |
|---|---|---|
| `/hooks/*` | Jira and webhook triggers cannot sign in | The secret in the path (already) |
| `/mcp` | MCP clients send a bearer token, not a browser cookie | `FOREMAN_TOKEN` / `FOREMAN_VIEW_TOKEN` (§4.4) |

Everything else, including `/mock/*`, the static UI and `/api/*`, requires a signed-in person.
`/mock/*` should additionally be switched off in production (`FOREMAN_MOCKS=0`) once a real Jira
and real flows are configured, since anyone signed in could otherwise drive the practice
endpoints.

### 3.3 Environment

| Variable | Value in Azure |
|---|---|
| `FOREMAN_HOST` / `FOREMAN_PORT` | `0.0.0.0` / `4517` (ingress target port) |
| `FOREMAN_BASE_URL` | `https://foreman.<env>.azurecontainerapps.io` or the custom domain |
| `FOREMAN_DATA_DIR` | `/data` (Azure Files) |
| `FOREMAN_SECRET_KEY` | secret ref → Key Vault |
| `FOREMAN_AUTH` | `easyauth` (new, §4.1) |
| `FOREMAN_TOKEN` | secret ref → Key Vault: editor token for MCP clients |
| `FOREMAN_VIEW_TOKEN` | secret ref → Key Vault: viewer token for MCP clients (new) |
| `FOREMAN_SQLITE_JOURNAL` | `delete` (new, §5) |
| `FOREMAN_WORK_DIR` | `/tmp/foreman` (new, optional): Copilot workspaces on local disk, not the share |
| `FOREMAN_MOCKS` | `0` once real services are configured (new) |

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

## 5. Storage on Azure Files

- New `FOREMAN_SQLITE_JOURNAL` (`wal` default, `delete` in Azure) read in `main.ts`, passed to
  the store, used in the `PRAGMA journal_mode` line in `store.ts`. WAL on SMB corrupts or fails
  because it relies on shared memory.
- Mount the share with `nobrl` in the volume's mount options if SQLite reports locking errors on
  SMB (byte-range locks over SMB are the usual cause). Safe only because there is one process.
- `vault.key` is not used when `FOREMAN_SECRET_KEY` is set; keep it that way in Azure.
- Copilot workspaces and `copilot-home` are many small files; put them on local disk
  (`FOREMAN_WORK_DIR`) so the share holds only the database. They are re-creatable.
- **Backups:** a nightly Container Apps **job** (or the app itself, via a scheduled trigger)
  runs `VACUUM INTO '/data/backup/foreman-<date>.db'`, then copies to blob storage with
  lifecycle-managed retention. Restore = stop the app, replace the file, start.
- Deploys restart the single replica; runs in progress follow the engine's existing restart
  behaviour. Note the short downtime in the runbook.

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
| **D. Container** | `Dockerfile`, `.dockerignore`, `FOREMAN_SQLITE_JOURNAL`, `FOREMAN_WORK_DIR`, `FOREMAN_MOCKS` | Build and run the image locally with a mounted folder; demo mode in the container |
| **E. Azure** | `deploy/azure/*.bicep`, app registration steps, GitHub Actions deploy workflow, backup job, runbook in `docs/` | Deploy to a test resource group; sign in as viewer and editor; Jira webhook from outside reaches `/hooks/jira/…` |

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

## 9. Not covered, and honesty notes

- Nothing in this plan has been deployed. Easy Auth header shapes follow Microsoft's
  documentation and will be tested only with forged headers locally until a real deployment.
- SQLite on Azure Files with a rollback journal is workable for one process with modest load;
  it is not fast. If it is, the VM alternative (§2) or Postgres is the next step.
- Horizontal scaling is not possible without moving the engine's scheduling and the event bus
  out of process. One replica is a deliberate limit, not an oversight.
