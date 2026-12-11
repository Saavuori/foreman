# apps/server — guide for agents

The transport layer: a Fastify app that exposes `@foreman/core` over HTTP, server-sent events
and MCP, serves the built web UI, and hosts the mock Jira and mock Teams endpoints. It contains
almost no logic of its own, and should stay that way. Read the root [AGENTS.md](../../AGENTS.md)
first.

## Files

| File | Role |
|---|---|
| `src/main.ts` | Process entry: reads environment, builds the web app if it was never built (not under `npm run dev`), takes the data folder's lock, builds the server, starts the demo and backups, listens |
| `src/auth.ts` | `accessOf(req, options)`: who is calling and whether they may edit — no auth, bearer tokens (edit and view) or the platform's sign-in headers (`easyauth`) |
| `src/lock.ts` | `acquireInstanceLock`: one Foreman per data folder, with heartbeat and takeover by a newer `FOREMAN_RELEASE` |
| `src/backup.ts` | `backupNow` / `startBackups`: nightly `VACUUM INTO` copies, uploaded to blob storage with the managed identity |
| `src/app.ts` | `buildApp(options)` — all routes. A fresh install starts empty; the Board's getting-started checklist takes it from there |
| `src/mcp.ts` | `createMcpServer(backend)` — tools, resources and prompts from the registry |
| `src/mcp-stdio.ts` | A stdio MCP server that forwards to a running Foreman over HTTP |
| `src/probe.ts` | `probeMcp` — starts an MCP server (stdio or http) and lists its tools, for `connections.test`. Passed to core as an option because core has no MCP client |
| `src/demo.ts` | `startDemo` — the sample data from core's `loadSamples`, plus two practice Power Automate flows, a batch and the ticket generator |
| `src/server.test.ts` | Integration tests over real HTTP and a real MCP client |

## Routes

| Route | Purpose |
|---|---|
| `GET /healthz` | `{ ok: true }` for the hosting platform's probes. Unauthenticated; touches nothing |
| `GET /api/capabilities` | `registry.describe()` — names, descriptions, JSON schemas, `viewable` |
| `POST /api/rpc/:name` | Invoke a capability. Body is the input; answer is `{ result }` or `{ error, code }` |
| `GET /api/stream` | Server-sent events: `run`, `event`, `approval`, `change` (ids only, never payloads) |
| `POST /mcp` | MCP over Streamable HTTP, **stateless**: a new server per request. `GET`/`DELETE` answer 405 |
| `POST /hooks/:id/:secret` | Webhook triggers. The secret in the path is the credential |
| `POST /hooks/jira/:secret` | Jira webhook: makes Foreman check Jira now (`work.nudge`). The body is ignored on purpose |
| `/mock/jira/rest/api/:v/*` | Mock Jira (v3 as Cloud, v2 as Data Center) |
| `GET /mock/jira/browse/:key` | A plain HTML page for a mock ticket — what "Open in Jira" links to |
| `POST /mock/teams/:channel` | Accepts what a Teams Workflows webhook accepts |
| `/mock/flow/*` | Practice Power Automate: `workflows/:id/triggers/manual/paths/invoke?sig=` (POST), `workflows/:id/runs/:run/response?sig=` (GET, the status address of an asynchronous response) and `login/:tenant/oauth2/v2.0/token`. The flows check their own signatures. Foreman calls it in-process; this route serves the same flows over HTTP |
| `POST /mock/model/v1/chat/completions` | Mock model: an OpenAI-compatible endpoint for running the Copilot runtime with no key (`mockModelReply`) |
| `/mock/powerplatform/*` | The practice Power Platform tenant over HTTP: `login/:tenant/oauth2/v2.0/token`, `environmentmanagement/*`, `dataverse/:env/api/data/v9.2/*`. Foreman itself uses it in-process; this route lets a test or a person drive the real HTTP client against it |
| everything else | The built UI from `apps/web/dist`, with `index.html` as the fallback |

**App functionality never gets its own route.** If the UI or an agent needs something, add a
capability in `packages/core`; `/api/rpc` and `/mcp` expose it automatically. New routes are
only for things that are not capabilities by nature: an inbound protocol (a webhook receiver)
or a stand-in for an outside service (the mocks).

## Authentication

- Default bind is `127.0.0.1`. `main.ts` refuses any other host unless `FOREMAN_TOKEN` is set or
  `FOREMAN_AUTH=easyauth`.
- `/api/*` and `/mcp` go through `accessOf` (`auth.ts`) in the `onRequest` hook, which puts the
  result on `req.access`. Modes (`FOREMAN_AUTH`):
  - `none` (loopback, no token): everyone may edit.
  - `token`: `Authorization: Bearer` must be `FOREMAN_TOKEN` (may edit) or `FOREMAN_VIEW_TOKEN`
    (view only), compared in constant time by `safeEqual`.
  - `easyauth`: Azure Container Apps' built-in sign-in sits in front, set to allow anonymous
    requests. The person comes from `X-MS-CLIENT-PRINCIPAL` (base64 JSON claims) and
    `X-MS-CLIENT-PRINCIPAL-NAME` / `-ID`; app role `Foreman.Editor` may edit, `Foreman.Viewer`
    may look, neither is a 403. No person and no token is a 401 with `signIn`, the platform's
    sign-in address, which the UI follows. Bearer tokens still work (MCP clients). These headers
    are trusted only in this mode: never infer it.
- What a viewer may do is decided by the registry, not here: the server only passes
  `canEdit` on the actor. A refusal is `forbidden` → 403.
- `/healthz` is unauthenticated and says nothing but "up".
- `/hooks/*` is authenticated by the per-trigger secret in the path, also constant-time.
- `/mock/*` is unauthenticated on purpose: it stands in for outside services. Do not put
  anything real behind it. `FOREMAN_MOCKS=0` (the Azure deployment) answers 404 there.

If you add a route, decide which of these it falls under and say so in a comment.

## Actors

Each call is attributed for the audit log. `/api/rpc` is `user:local` unless the caller sends
an `x-foreman-client` header (the stdio bridge does), in which case it is `mcp:<client>`. Behind
the platform's sign-in it is the person: `user:<name> · <Entra object id>`. Every actor from a
request carries `canEdit` from `req.access`.
`/mcp` is always `mcp:<client>`, taken from `x-foreman-client` or the user agent. A button
answered on a Teams card a Power Automate flow posted is decided as `teams:<name> · <Entra object id>`; Foreman takes it from the flow's response to its own request, so no route receives it.

## MCP (`mcp.ts`)

- **Tools** are the capabilities: name with dots → underscores, the capability's JSON schema,
  `readOnlyHint` and `destructiveHint` from its flags. Results are JSON text.
- **Resources**: `foreman://agents/<id>` and templates for runs — read-only views for clients
  that prefer resources.
- **Prompts** (`PROMPTS`): ready-made multi-step instructions such as `investigate-run`.
  Tool names inside prompt text are the underscore form.
- `INSTRUCTIONS` is the server's own description to the connecting model; keep it current when
  a new area is added.

`createMcpServer` takes a `backend` of `{ describe, invoke }`, so the same code serves the HTTP
endpoint (calling the registry directly) and the stdio bridge (calling `/api/rpc`). The stdio
bridge reads `FOREMAN_URL` and `FOREMAN_TOKEN`.

A test asserts the MCP tool list equals `/api/capabilities`. It will fail if you filter or
rename tools here.

## Mock Jira routes

The mock's data lives in `MockJira` (core); the routes here only translate HTTP. The real
`JiraClient` is pointed at these routes, so they must answer with Jira's shapes: `issues` +
`isLast` for v3 search, `issues` + `startAt` + `total` for v2, `errorMessages` / `errors` on
failure, 204 for a transition. When you add a client call, add its route for `:v` (both
versions), keep the shape faithful to Jira's documentation, and note in your report that only
the mock was exercised.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `FOREMAN_PORT`, `FOREMAN_HOST` | `4517`, `127.0.0.1` | Where to listen |
| `FOREMAN_TOKEN` | unset | Bearer token for `/api` and `/mcp` that may edit |
| `FOREMAN_VIEW_TOKEN` | unset | Bearer token that may only look |
| `FOREMAN_AUTH` | `token` with a token, else `none` | `none`, `token` or `easyauth` (above) |
| `FOREMAN_MOCKS` | on | `0`: no `/mock/*` routes |
| `FOREMAN_SQLITE_JOURNAL` | `wal` | `delete` on a network share |
| `FOREMAN_WORK_DIR` | the data dir | Copilot home and workspaces |
| `FOREMAN_RELEASE` | unset | Sortable deploy stamp for the lock's takeover |
| `FOREMAN_BACKUP`, `FOREMAN_BACKUP_URL`, `FOREMAN_BACKUP_CLIENT_ID`, `FOREMAN_BACKUP_HOUR` | off | Nightly database copies (`backup.ts`) |
| `FOREMAN_DATA_DIR` | `./data` | Database, `vault.key`, Copilot workspaces |
| `FOREMAN_BASE_URL` | derived | Public address, used in links and webhook URLs |
| `FOREMAN_SECRET_KEY` | unset | Passphrase for the vault instead of the key file |
| `FOREMAN_GITHUB_TOKEN` | unset | Token for the Copilot runtime |
| `FOREMAN_CONCURRENCY` | `4` | Runs in parallel |
| `FOREMAN_DEMO=1` or `--demo` | off | Demo mode |
| `FOREMAN_LOG=1` | off | Fastify request logging |

A new variable is read in `main.ts`, passed as an option, and documented here and in
`README.md`.

## Demo mode (`demo.ts`)

In memory, nothing written to disk. It must keep working with no outside service: no Copilot,
no Jira, no Teams. When you add a feature, make the demo show it — an agent, a seeded ticket
with the right `mock:` label, a rule — because the demo is how changes are checked by eye.
Things that call the mock Jira over HTTP must wait until the server is listening (see the
delayed batch creation).

What the demo sets up beyond agents and rules: a practice Power Automate flow channel,
"Approvals (Power Automate)", with approvals and questions sent there (their cards have working
buttons in the Teams preview, and the answer is collected by polling as with a real flow); a
second practice flow behind a "Post to Teams" connection, used by the "Teams announcer" agent; everything else to a Workflows-style preview channel; mock Jira
announcing new tickets on the Jira webhook (polling only every 30 s); and "Model-backed reader",
an agent on the real Copilot runtime with the mock model as its provider. Running that agent
starts the Copilot CLI and writes its session state and a workspace under the data folder,
the one exception to "nothing written to disk".

## Tests (`server.test.ts`)

One server is started in `beforeAll` for the whole file, in memory, on a random port, with a
token, and a real MCP client is connected. Helpers: `rpc(name, input)` → `{ status, body }`,
`tool(name, args)` → parsed MCP result.

- Suites run in file order and **share state**. Later suites see tickets, agents and
  notifications from earlier ones. Assert with `toBeGreaterThanOrEqual` or filter by a name you
  created, and restore any setting you change.
- `baseUrl` is `http://test`, so the configured Jira site `http://127.0.0.1:<port>/mock/jira`
  counts as a "real" site — which is how sign-in is tested against the mock.
- `foreman` (the core services) is available to reach mock internals such as
  `foreman.mockJira.requiredAuth`.
- Work is asynchronous. Poll for a state (`settle`, `waitFor`); never sleep a fixed time.
