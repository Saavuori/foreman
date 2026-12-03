# packages/town — guide for agents

The **Town** page: Foreman's agents at work as an isometric 3D town (Three.js). Foreman is the Town
Hall, each agent a workshop, each service an agent touches (Jira, Power Platform, Teams, Azure…) a
building raised the first time it is used, and every tool call a little worker walking that errand
with a tag saying what it is doing. Read the root [AGENTS.md](../../AGENTS.md) first.

It began as a separate prototype ("Hivetown") and was merged in here so there is one project.

## How data gets in

```
Foreman capabilities ──► apps/web/src/town/feed.ts ──► ForemanTranslator ──► town events ──► TownView
 (agents.list, runs.list,     (rpc + live topics)        (src/foreman.ts)    (src/events/     (src/view.ts)
  runs.events, work.list)                                                     schema.ts)
```

- **The feed** (`apps/web/src/town/feed.ts`) is the only part that talks to the server, and only
  through `rpc` and `onTopic`, like every page. It follows runs while they are not finished, pulls
  each run's events after a cursor, and finishes a run with its result. Runs already under way when
  the page opens are joined where they are (`joinRun`), not replayed.
- **The translator** (`src/foreman.ts`) is pure and stateful: Foreman data in, town events out, each
  once. Foreman agents are long-lived, so a finished run is an `agent.result` (crate and confetti, or
  smoke), not the end of the agent. A sub-agent is a short-lived workshop (`agent.spawn`…`agent.done`).
  Approvals and questions put the agent "waiting on a person". Active tickets are the quest board.
- **The town** (`src/view.ts`) owns the renderer, camera, loop and labels. Mount it into an element,
  `push` events, `setLook` to change theme, `dispose` when the page goes away.

No capability or server change was needed; if the town ever needs data that no capability gives,
add a capability in `packages/core` first.

## Files

| Path | Role |
|---|---|
| `src/foreman.ts` | Foreman → town events. Unit-tested in `test/foreman.test.ts` |
| `src/view.ts` | `TownView`: renderer, camera, animation loop, labels, theme switching |
| `src/events/schema.ts` | The town's own event language (`WorldEvent`) |
| `src/world/model.ts` | Pure reducer of town events: agents, tool calls in flight, services used, plan |
| `src/world/services.ts` | **Service catalog**: which building a tool call visits, fetch vs deliver, the tag text |
| `src/world/tools.ts` | Tool families for built-in tools (Copilot CLI and Claude Code names) |
| `src/world/layout.ts` | 6 workshop lots and 12 service sites, handed out most visible first |
| `src/world/pathing.ts` | Road graph and A* routing |
| `src/director/director.ts` | Choreography: errands, minimum time on screen, batching (×N), catch-up, pack-up of idle workshops |
| `src/render/*` | Three.js: the town and its buildings, workshops, instanced workers and props, particles, camera, DOM labels, themes |
| `test/*` | Vitest, run by the root `npm test` |

## The service catalog

Every tool call is classified by the words in its name (`jira_get_issue` → "jira get issue"):

| Service | Recognised by | Building |
|---|---|---|
| Confluence | `confluence` (checked before Jira: `mcp-atlassian` serves both) | Library |
| Jira | `jira`, `atlassian` | Ticket office |
| Microsoft Learn | `microsoft learn`, `microsoft docs` | Academy |
| Power Platform | `pp_*`, `pac`, `power platform`, `dataverse`, `dlp` | Power station with the DLP shield |
| Teams, Mail | `teams`; `outlook`, `mail`, `email` | Message tower, post office (a paper plane on send) |
| Azure | `az`, `azure` (e.g. the `run_azure_cli` connection tool) | Portal |
| Any other MCP server | `mcp__<server>__…` | A portal named after the server |
| Built-in tools | `view`, `grep`, `edit`, `bash`… | Library, mine, scaffold on the agent's workshop, forge… |
| `report_progress` / `ask_for_info` | Foreman's own agent tools | Quest board / shown as "waiting on a person" |

Get, list and search calls are **fetches** (the worker comes back carrying the service's prop);
send, create, comment, grant… are **deliveries** (it carries the prop there). The verb is found after
skipping service words, so `jira_add_comment` and `pp_env_create` are deliveries. To add or restyle a
service, add an entry to `CATALOG` and a case to `test/services.test.ts`.

## Themes

`src/render/theme.ts`: **Classic** (default) and **Lair** (an original villain-lair island with
round helper bots). **Christmas** layers snow, a lit tree, Santa hats and gift boxes on either, and is
on automatically from 20 November to 6 January. The page remembers the viewer's choice in
`localStorage` (`foreman.town.*`). Characters are original designs; do not imitate characters from
films or games.

## Framing and labels

- **The camera fits the island to the stage** (`render/camera.ts`): whatever the stage's shape, the
  island fills it, and it stays fitted through resizes until the viewer pans or zooms; F or the page's
  "Fit town" button brings that back. The page passes the corner the Tools used list covers
  (`setOverlay`), and the fitted view moves the island left and shrinks it only as far as needed to
  keep clear of it.
- **Sizes come from `world/layout.ts`.** Scenery around the island (floating rocks, clouds, the
  volcano, snow, the shadow area) is placed relative to `ISLAND_R`; change the radii there, not in the
  renderer. Walking speed in the director was raised with the town's size.
- **Labels have an importance** (`LabelPriority` in `render/labels.ts`): a waiting agent, agents and
  the hall always show (stacking if two land in one place); service names, the quest board and worker
  tags fade out while they would cover a more important label. A new kind of label needs a priority.

## Rules that are easy to break

- **Colours.** The 3D scene has its own palette; anything drawn in the DOM (labels, the Tools used
  list) uses the app's tokens. Hi-vis amber and hazard stripes mean "waiting on a person" here too:
  only a waiting agent's label gets them, and no building or theme uses them.
- **`noUncheckedIndexedAccess`** is on, and the web build type-checks this package with the app's
  settings. Index into arrays with `!` only where the index cannot be out of range.
- **This package needs the DOM**, so the root `npm run typecheck` checks it with its own tsconfig
  (`tsc -p packages/town/tsconfig.json`); the root tsconfig excludes it.
- **Three.js is loaded only on the Town page** (`React.lazy` in `App.tsx`). Do not import
  `@foreman/town` from any other page, or every page pays for the renderer.
- **Clean up.** `TownView.dispose` must stop the loop, the resize observer and the camera's window
  key listeners, and free GPU resources. The camera ignores keys while someone is typing.

## Checking your work

`npm test` covers the translator, reducer, catalog, routing and director. For anything visual:
`npm run build`, `npm run demo`, open `#/town`. The demo's runs stop for approvals; approve a few on
the Approvals page to set the work moving, and watch the Tools used list fill in. Look at a wide
and a narrow window, both themes, Christmas on and off, and the browser console.
