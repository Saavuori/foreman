# Foreman

Orchestration for autonomous agents on the GitHub Copilot SDK. Configure agents, triggers and
guardrails in a web UI; every action is also an MCP tool.

Plans: [PLAN.md](PLAN.md) (overall), [PLAN-2-work-queue.md](PLAN-2-work-queue.md) (Jira, Teams, mock),
[PLAN-3-power-platform.md](PLAN-3-power-platform.md) (Power Platform administration).

![The Board: approvals and a question waiting on a person, run totals for the last day, and what is on shift now](docs/screenshots/board.png)

*The Board — what needs a person, what is running, and how the last day went. All screenshots in
this file are from `npm run demo`, so the tickets, agents and numbers are the demo's own.*

## Get started

Needs Node 22.13 or newer. No Copilot subscription, Jira or Teams account is needed to start.

```bash
npm install
npm start          # builds the web app on first start; data saved in ./data
```

Open http://localhost:4517 and follow the **Get started** checklist on the Board:

1. **Create your first agent** from a template (ticket summary, bug triage, ticket planner,
   answer from docs). It runs on the simulator, so there's no model and no cost, and it asks before it changes anything.
2. **Try it on the test bench.** "Use an example task" fills in a task with a real ticket from
   the built-in practice Jira. Watch the trace and approve the step it stops at.
3. **Choose where tickets come from:** the practice Jira works straight away; your own Jira
   needs its address and a token.
4. **Send tickets to an agent** with a routing rule.

Later, when you are ready: notifications (Teams, or the built-in Teams preview), a real model,
and an MCP client. Each step is ticked from what is actually set up. **Load sample data** on the
same card fills the app with sample agents and tickets to look around in; one click removes
them again.

Or look around first with `npm run demo`, which keeps everything in memory and feeds itself work.

The MCP endpoint is http://localhost:4517/mcp.

The **Connect** page shows the endpoint, ready-made client settings, and a console where every
capability can be called by hand:

![Connect page: MCP endpoint, client configuration for Claude Code and JSON clients, runtime status and the capability console](docs/screenshots/connect.png)

For UI development run `npm run dev` (server with reload on 4517, Vite on 5173).

## Work queue

The **Work** page is a board of tickets taken from Jira: inbox → queued → working → needs you →
review → done, with failed off to the side. Routing rules decide which agent gets which ticket;
a ticket can be attempted several times, held, reordered, reassigned or skipped.

Until a real Jira site is configured, intake uses a **built-in mock Jira** (same REST shapes, seeded
with tickets, with a ticket generator). Give a mock ticket a label such as `mock:needs-approval`,
`mock:asks-question` or `mock:flaky` to choose how the mock agent behaves on it. Everything on the page is also an MCP
tool (`work_*`, `routing_*`, `jira_*`, `mockjira_*`).

![Work board: columns for inbox, queued, working, needs you, review and done, with approve and answer buttons on the tickets that need a person](docs/screenshots/work-board.png)

## Batches, flow and the timeline

Three more views on the Work page:

- **Batches** — track a set of tickets as one job: a Jira filter (a sprint or an epic is a filter
  too), a list of keys, or both. Each batch shows done / working / waiting on a person / failed /
  queued, its cost, and a finish estimate from its own pace. One notification ("Batch finished")
  goes out when every ticket has finished. The board can be filtered to one batch.
- **Flow** — tickets done per day, cycle time, queue depth over time, load and results per agent
  with cost per ticket, the share of tickets that needed a person, and tickets waiting too long.
- **Timeline** — one lane per agent with each run as a bar, and the stretches spent waiting on a
  person marked. Shows load, idle gaps and overlaps.

Over MCP: `batches_*`, `work_flow`, `work_timeline`.

![Batches view: the "Docs catch-up" batch with its progress bar, cost and filter, next to the form for a new batch](docs/screenshots/work-batches.png)

![Flow view: tickets done per day, cycle time, share needing a person, cost per ticket and queue depth over time](docs/screenshots/work-flow.png)

![Timeline view: one lane per agent, with run bars and hatched stretches where a run waited on a person](docs/screenshots/work-timeline.png)

The demo had been running for only a few minutes when these were taken, so Flow has a single day
of data and the Timeline a few minutes of runs.

## Town

The **Town** page shows the same live activity as a small isometric 3D town. Foreman is the Town Hall,
each agent a workshop, and each service the agents touch (Jira, Power Platform, Teams, Azure,
Confluence, any MCP server) gets its own building the first time it is used. Every tool call is a
worker walking to that building and back, with a tag saying what it is doing ("get issue · PLAT-12",
"✓ access grant · HR Dev"); work arrives as a messenger from the Town Hall, a finished run sends back
a crate, and an agent waiting on a person gets the amber label. The **Tools used** list beside it
counts every service the agents have called, with failures and the last action.

Pick **Classic** or **Lair** for the look; **Christmas** adds snow, a lit tree and Santa hats, and is
on by default from 20 November to 6 January. Drag to move around, scroll or pinch to zoom, Q and E to
turn. The page reads only what the other pages read (`agents.list`, `runs.list`, `runs.events`,
`work.list`), so it adds nothing to the API.

![Town: workshops for the demo's agents, workers carrying out tool calls with tags, and the Tools used list](docs/screenshots/town.png)

## Connecting a real Jira

Under **Tools → Jira → Jira connection**, enter the site address and how to sign in:

- **Jira Cloud** — the account's email and an [API token](https://id.atlassian.com/manage-profile/security/api-tokens).
- **Jira Data Center** — a personal access token.

The token is stored encrypted under **Secrets** and is never shown again. "Save and test" asks Jira
who the credentials belong to. Leave the site empty to go back to the built-in mock.

**Updates to tickets** is off until you turn it on. When on, Foreman itself comments on a ticket
when work starts, when an agent asks a question, and when it finishes or fails, and can move the
ticket to a status you name for each of those points.

## What agents can do in Jira, and asking a person

Foreman gives every agent two tools on any runtime: `report_progress` (drives the progress bar)
and `ask_for_info` (asks a person a question and waits; the ticket moves to *Needs you* until it
is answered on the board, the Approvals page or with `work.answer`).

Switch on the Jira tools per agent in the studio: `jira_get_issue`, `jira_search`,
`jira_add_comment`, `jira_transition`, `jira_create_subtask`. The ones that change a ticket go
through the agent's guardrails, so a rule `jira_transition → ask` keeps a person in the loop.

![Agent studio for "Bug triage": instructions, runtime, mock scenario, built-in tools, and on the side a test bench, triggers and revisions](docs/screenshots/agent-studio.png)

## Tools: Power Platform, Jira, Confluence, GitHub, Teams and more

Everything Foreman and its agents reach is under **Tools**: Power Platform, Jira, Confluence,
GitHub, Teams, MCP servers and other tools. The overview shows, for each one, whether it is set up, its main
settings, the tools it gives agents (what each does, and whether it reads, changes or destroys)
and which agents use it; open one to configure it. The same list is `tools.catalog` over MCP.
Set each tool up once, then switch it on for the agents that need it in the studio's Tools
section. A change to a connection reaches every agent that uses it from its next run.

- **Presets** for Jira (Foreman's own tools), Confluence Data Center and Cloud (the
  `mcp-atlassian` MCP server), GitHub (GitHub's MCP server, or the `gh` command line with its own
  token), Microsoft Learn and Microsoft release communications (Microsoft's hosted MCP servers for
  documentation, the Microsoft 365 roadmap and Azure updates; public, read only, no sign-in), the Azure CLI, the Power Platform CLI (`pac`), the Azure MCP
  server, Power Automate flows, and any other command-line tool or MCP server. A custom MCP server
  can be hosted (an address, with a key in `Authorization` or a header of its own, such as
  `X-Api-Key`) or started by Foreman (a program, with the key in an environment variable), and you
  name the tools that only read, which then run without asking. Tokens typed into a preset go straight
  into the encrypted vault. For administering a Power Platform tenant, prefer the dedicated tools
  below: they have per-agent identities and protected environments, which `pac` cannot give.
- **Rules per connection.** For a command line, word patterns: the Azure CLI preset allows
  `az * list` and `az * show`, never allows `az * delete` or `az login`, and asks a person for
  anything else. For an MCP server, its tool names. An agent's own guardrail rules come first.
- **Command lines are run by Foreman**, without a shell, so they work on every runtime (also the
  simulator and your own model key), each command is checked against the rules and shown in the
  trace, and a connection can have its own sign-in: the Azure CLI preset can keep a separate
  `az login` per connection.
- **Power Automate flows as tools.** *Post to Teams* lets an agent post a message (Foreman builds
  the card, so an agent cannot add buttons), *Ask a person in Teams* waits for an answer, and
  *Other Power Automate flow* calls any flow with an HTTP trigger — you say what the agent fills
  in and whether calling it changes or deletes something, and the guardrails decide from that. The
  flow's address is kept in the vault; the agent never sees it.
- **Test** runs a harmless command (`az account show`, `pac org who`, `gh api user`) or starts the
  MCP server and lists its tools; an MCP server is also started once when it is added. Tools then
  shows each tool with the server's own description and whether the connection's rules let it run
  without asking, without starting the server again.

Honest limits: MCP server connections (Confluence, GitHub, Microsoft Learn, Azure MCP) load only on the Copilot runtime
(with a Copilot account or the agent's own model key), not in the simulator, like any agent MCP server. `pac` keeps one sign-in per user on the server, so
every Power Platform connection uses the profile selected there. Commands run in a temporary
folder, not in a repository or the agent's workspace, so tools that act on local files (such as
`git log`) need the path in their arguments. None of the presets has been run
against a real Azure tenant, Power Platform environment, Confluence or GitHub yet; only the command
runner, the rules and the MCP test (against Foreman's own MCP endpoint) are tested.

## Power Platform administration

For a platform team running a Power Platform tenant. Agents get named tools, switched on per
agent like the Jira tools — they never run `pac`, PowerShell or raw HTTP, and never hold a token:

| Kind | Tools |
|---|---|
| Read | `pp_env_list`, `pp_env_get`, `pp_env_groups`, `pp_operations`, `pp_backups`, `pp_settings_get`, `pp_env_users`, `pp_env_roles`, `pp_api_get` (any GET, read-only identity) |
| Change | `pp_env_backup`, `pp_env_create`, `pp_env_add_to_group`, `pp_env_managed`, `pp_access_grant`, `pp_access_revoke` |
| Destructive | `pp_env_copy`, `pp_env_restore`, `pp_env_reset`, `pp_env_delete` — denied until a rule names them |

Control comes in layers. Foreman signs in as one of two app registrations: a **reader** (give it
*Power Platform reader*) for every read, and an **operator** (*Power Platform contributor*) only
for agents set to it. **Protected** environments — production and the default environment unless
switched off, plus any on the list — refuse every change whatever the rules say. Guardrail rules
can **name the environment**: `pp_env_reset@sandbox → ask`, `*@group:Finance → ask`,
`pp_access_grant@role:Basic User → allow`. Before asking, a tool looks the environment up and,
where Power Platform can, checks the change with it, so an approval reads "Reset HR Dev (sandbox,
group HR) … Checked: would be accepted".

Until you set the API address under **Tools → Power Platform**, everything runs against a built-in
practice tenant with seven environments, users, roles and backups. The sample data adds three
platform agents and five platform tickets (project PLAT) to the practice Jira. Not tried against a
real tenant yet; see [the area guide](packages/core/docs/power-platform.md) for what is unverified.

## Secrets

Credentials are encrypted at rest (AES-256-GCM), can be stored and used but never read back — in
the UI, the API or MCP — and are removed from run traces if a value ever appears in one. The key
is a file, `vault.key`, in the data directory (back it up with the database), or is derived from
`FOREMAN_SECRET_KEY` when that is set. MCP server settings may hold `{{secret:NAME}}` in a header
or environment value. Notification channel addresses are encrypted the same way.

## Notifications

Approvals, failed and finished tickets, tickets waiting too long, Jira outages and a daily digest
all land in the in-app **inbox**. Rules decide which of them also go to a **channel**:

- **Teams (Power Automate)** — paste the HTTP URL of a Power Automate flow built from Foreman's
  "notify and ask" template. Approvals and questions arrive with working **Approve**, **Deny** and
  answer buttons; the flow waits for a person and hands the answer back when Foreman checks, and
  the decision is recorded as that Teams user (and audited so). Foreman always makes the call, so
  it needs no public address and no bot registration. An optional list of approvers limits who
  may decide. Needs Power Automate Premium for the HTTP trigger.
- **Teams webhook** — the address of a Teams *Workflows* webhook ("When a Teams webhook request is
  received"). Cards with buttons that open Foreman and Jira; no premium licence.
- **Teams preview** — a built-in stand-in that renders the same cards, so rules and card design can
  be tested without a tenant. Practice flows (a button when adding a channel) post here, and their
  buttons work, through the same polling path as a real flow.
- **Webhook** — plain JSON to any URL.

Every delivery is logged with its result; failures are retried twice.

![Teams preview: "Approval needed" cards from a Power Automate flow with Approve and Deny buttons, and one already answered](docs/screenshots/teams-preview.png)

Jira can also call Foreman: give Jira the address under Tools → Jira → Instant pickup
as a webhook, and new tickets are picked up at once instead of at the next check.

## No Copilot subscription needed

New agents use the **mock runtime**: scripted scenarios (clean success, stops for approval, tool
failure, flaky, timeout, over budget, sub-agents, wrong result shape) that go through the real
guardrails, approvals, budgets and traces. Pick a scenario per agent in the studio, or put
`[mock:name]` in a prompt.

Every run, mock or not, leaves a trace — each policy decision, tool call and model call, with
timing — plus its cost, result and prompt, and can be replayed:

![Run trace: the shift log of a succeeded Bug triage run with its stages, allowed tool calls and timings, next to totals, the result and the prompt](docs/screenshots/run-trace.png)

Or **bring your own key**: an agent on the `copilot` runtime can name its own model provider
(OpenAI-compatible, Azure OpenAI or Anthropic), endpoint and a stored API key, and then runs on the
real Copilot agent runtime with no Copilot subscription. Foreman's tools and guardrails work as
usual; the agent's own MCP servers do not load in this mode (the runtime allows them only with a
Copilot account). The built-in endpoint `/mock/model/v1` stands in for a provider, so this path
runs here without any key — the demo's "Model-backed reader" uses it. No real provider has been
tried yet, and runs on a Copilot subscription have not been tried at all.

## Working on the code

`AGENTS.md` is the guide for coding agents (and people) changing this repository. It links to a
guide for each part: core, capabilities, the run engine, the work queue, notifications, secrets,
the server, the web UI and the Copilot adapter.

## Layout

| Path | What |
|---|---|
| `packages/core` | Domain model, capability registry, run engine, policy, triggers, mock runtime, SQLite store |
| `packages/runtime-copilot` | Copilot SDK adapter |
| `packages/town` | The Town page's 3D view (Three.js) and the Foreman → town translator |
| `apps/server` | HTTP API, live stream, webhooks, MCP server, demo mode |
| `apps/web` | React UI |
| `spike` | The first SDK spike and its findings |

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `FOREMAN_PORT` / `FOREMAN_HOST` | `4517` / `127.0.0.1` | Where to listen. A non-loopback host requires a token or `FOREMAN_AUTH=easyauth` |
| `FOREMAN_TOKEN` | unset | Bearer token for the API and MCP. It may change things |
| `FOREMAN_VIEW_TOKEN` | unset | A second bearer token that may only look (view-only mode) |
| `FOREMAN_AUTH` | `token` if a token is set, else `none` | `easyauth`: people sign in through Azure Container Apps' built-in sign-in, and their Entra app role `Foreman.Editor` or `Foreman.Viewer` decides what they may do. Only behind that platform |
| `FOREMAN_DATA_DIR` | `./data` | Database and workspaces |
| `FOREMAN_WORK_DIR` | the data folder | Where the Copilot runtime keeps its workspaces, when the data folder is on a network share |
| `FOREMAN_SQLITE_JOURNAL` | `wal` | `delete` when the data folder is on a network share (Azure Files) |
| `FOREMAN_SECRET_KEY` | unset | Passphrase for the secrets vault, instead of the `vault.key` file |
| `FOREMAN_GITHUB_TOKEN` | unset | Token for the Copilot runtime instead of the signed-in user |
| `FOREMAN_MOCKS` | on | `0` switches off the practice Jira, Teams, Power Automate and Power Platform routes. Jira must then be a real site |
| `FOREMAN_BACKUP` / `FOREMAN_BACKUP_URL` | off | `1`: a nightly copy of the database in the data folder. A blob container address: uploaded there with the managed identity (`FOREMAN_BACKUP_CLIENT_ID`), at `FOREMAN_BACKUP_HOUR` UTC (2) |
| `FOREMAN_RELEASE` | unset | Sortable deploy stamp. A newer release takes the data folder over from a running Foreman; set by the Azure deploy |

## Running in Azure

Foreman runs on Azure Container Apps with Microsoft Entra sign-in and two roles: **viewers** see
everything and change nothing, **editors** do everything. Setup, deploys, backups and restore:
[docs/azure.md](docs/azure.md). Locally, `FOREMAN_VIEW_TOKEN` gives the same view-only mode to
whoever uses that token.

## Test

```bash
npm test
npm run typecheck
```
