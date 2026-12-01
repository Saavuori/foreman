# Notifications

Files: `src/notify.ts` (NotifyHub, MockTeams, card builders), `src/capabilities/notify.ts`,
`src/flows.ts` (FlowHub, MockPowerAutomate), `src/capabilities/flows.ts`.

## Flow

```
something happens ──► NotifyEvent ──► inbox (always) ──► rules ──► channels ──► delivery log
```

1. A source builds a `NotifyEvent` and calls `notify.emit(event)`.
2. `emit` inserts it into the in-app inbox (`notifications` table). `dedupe_key` is unique: a
   repeat returns `false` and nothing is sent. **Every event needs a stable, specific
   `dedupeKey`** (`approval:<id>`, `failed:<itemId>:<attempt>`), or it will either repeat or be
   swallowed.
3. Each enabled rule that matches (event kind, optional agent, optional Jira project) selects a
   channel; a channel receives an event once even if several rules match.
4. `deliver` posts it, retrying twice (delays in `RETRY_DELAYS_MS`), subject to a per-channel
   rate limit. Every outcome is written to `deliveries`: `sent`, `retrying`, `failed`,
   `skipped`.

## Event kinds

`EVENT_KINDS` in `notify.ts` is the list; the key is stored, the value is the label people see.

| Kind | Raised by |
|---|---|
| `approval_needed`, `question_asked` | bus `approval` (pending) |
| `ticket_review`, `ticket_done`, `ticket_failed` | bus `work` |
| `run_failed` | bus `run`, for runs that are not ticket attempts |
| `ticket_aging` | `checkAging()`, once a minute |
| `intake_failed`, `jira_write_failed`, `custom` | bus `notice`, or `notify.send` |
| `batch_done` | `BatchHub` |
| `digest` | cron (`sendDigest`) |

Adding a kind — all four, or the type-checker or a test will tell you:

1. Add it to `EVENT_KINDS`.
2. Emit it: either from a bus listener in `NotifyHub`, or by calling `notify.emit` from the hub
   that knows (as `BatchHub` does). For a plain message from another hub, emit a bus `notice`
   and add the kind to the `notice` union in `registry.ts`.
3. Add a sample to `samples` in `capabilities/notify.ts` (used by `notify.preview` and the
   channel test button). The record is typed by kind, so a missing sample is a compile error.
4. Decide whether the demo's rule should include it (`apps/server/src/demo.ts`).

## Shape of an event

```ts
{ kind, severity: "info" | "success" | "warning" | "error",
  title,            // one line; names the ticket or agent
  text,             // one or two sentences
  facts: [["Ticket", "PAY-12"], …],
  links: [{ title: "Review and decide", url }],   // first link is where to act
  path: "/work/wrk_…",                            // in-app route for the inbox
  dedupeKey, agentId?, project?,
  decision?: { approvalId, question } }           // only approvals and questions
```

`decision` is what lets a flow channel add buttons. Only `onApproval` sets it.

`agentId` and `project` exist so rules can narrow by them; set them when known.

## Channels

| Kind | Payload | Notes |
|---|---|---|
| `teams_flow` | The flow contract below, `mode: "notify"` or `"ask"` | A Power Automate flow with an HTTP trigger. Approvals and questions get buttons; the answer comes back by polling |
| `teams` | `toTeamsPayload` — a `message` with one Adaptive Card 1.4 attachment | A Teams **Workflows** webhook ("When a Teams webhook request is received"). Links only; standard licence. Office 365 connector webhooks are retired |
| `mock_teams` | same payload as `teams`, kept in memory | The built-in preview; also reachable over HTTP at `POST /mock/teams/:channel` |
| `webhook` | `toWebhookPayload` — plain JSON | Any URL |

Cards are built by `toAdaptiveCard`. Keep to Adaptive Card 1.4 elements that Teams renders
(`TextBlock`, `FactSet`, `Input.Text`, `Action.OpenUrl`, `Action.Submit`). The web preview in
`apps/web/src/pages/Notifications.tsx` renders only what the builder produces — if you add an
element type to the card, teach the preview to draw it.

With `submit`, approvals get `Action.Submit` buttons whose `data.action` is `approve` or `deny`,
and questions an `Input.Text` named `answer` (required) plus a button with `data.action: "answer"`.
That is what Power Automate's *Post adaptive card and wait for a response* reads. Only a
`teams_flow` channel posts them; every other card is links-only.

A flow channel's `entra` flag lives in `channel_options` (a separate table, so `channels` needed no
new column). Channels of the retired Teams bot (`teams_bot`) are turned into disabled
`teams_flow` channels with no address when the hub starts, keeping their rules; the bot's tables
are dropped.

## Teams through Power Automate flows (`flows.ts`)

**Foreman makes every call; nothing in Microsoft 365 calls Foreman.** So Teams needs no public
address, no bot registration and no inbound route.

### The flow contract (version 1)

Foreman → flow, `POST <trigger URL>`:

```jsonc
{
  "foreman": 1,
  "mode": "notify" | "ask" | "action",
  "event": { "kind", "severity", "title", "text", "facts", "links", "path" },
  "card": { /* Adaptive Card 1.4 from toAdaptiveCard; post it as it is */ },
  "ask": { "id": "apr_…", "type": "approval" | "question", "recipient": "optional email", "timeoutMinutes": 60 },
  "input": { /* mode "action" only: the agent's arguments */ }
}
```

| Mode | The flow answers | Foreman |
|---|---|---|
| `notify` | `200` or `202`, any body | Delivery `sent` |
| `ask` | `202` + `Location` at once (Response action with **Asynchronous response** on). When a person has pressed a button, the status address returns `200` and `{ action: "approve" \| "deny" \| "answer" \| "timeout", answer?, responder: { name, email, aadObjectId } }` | Polls the status address, then decides (below) |
| `action` | `200` with JSON or text, or `202` + `Location` | Gives the result to the agent, following a `202` up to the connection's `waitSeconds` |

An ask flow that answers `200` with an answer straight away is accepted too. A `202` without a
`Location` fails the delivery with "Turn on Asynchronous response".

### Asks: approvals and questions

```
approval pending ─► rule picks a teams_flow channel ─► FlowHub.ask: POST { mode: "ask", card, ask }
  ─► 202 + Location: a flow_asks row (status address sealed), state "waiting"
  ─► tick(): check the status address — first after pollMs[0], then ×1.5 up to pollMs[1]
  ─► 200 + answer ─► approvals.decide as teams:<name> · <aadObjectId>
```

- `flow_asks` ties each status address to the approval it was sent for. **There is no route by
  which anything outside can submit a decision.** A decision is accepted only from the response
  to a request Foreman made for that approval.
- `approvers` (in `flows.configure`) narrows who may decide. An answer from anyone else is
  `refused`; the approval keeps waiting and a one-line notice says to decide in Foreman.
- Decisions go through `setDecider`, which `createForeman` wires to
  `registry.invoke("approvals.decide", …)`: the same checks, the same audit, the actor is the
  Teams user. The row is marked `deciding` first, so the approval event this raises is not taken
  for a decision made elsewhere.
- **Settled elsewhere** (UI, MCP, another channel, the run ended): `onApproval` marks waiting rows
  `settled`, stops checking, and posts a one-line notice ("Denied by someone in Foreman"). A card
  in Teams cannot be updated from outside the flow, so its buttons stay until someone presses one
  or the flow's wait (`timeoutMinutes`, the agent's approval timeout) runs out. A late press
  changes nothing: Foreman no longer reads that flow's answer.
- At start, waiting rows whose approval was expired by `engine.recover` become `settled`.
- States: `waiting`, `deciding`, `decided`, `settled`, `refused`, `timed_out`, `failed`
  (`flows.status` lists them with the reason).

**Trust, said plainly:** the flow reports who pressed the button. Foreman trusts the flow it
called, so whoever can edit that flow can forge an answer. Own the ask flow with a service
account, keep it in a solution, in an environment only the platform team can change.

### Signing in to a flow

- **Signed URL** (default): the trigger's *Who can trigger the flow* is *Anyone*; the `sig` in the
  address is the credential. Sealed in `channels.webhook_url`, masked when listed.
- **Entra** (`entra: true` on the channel or flow connection): the trigger is set to *Specific
  users in my tenant* with Foreman's app. Foreman gets a token by client credentials for
  `https://service.flow.microsoft.com/` with the tenant, client id and secret from
  `flows.configure` (secret by name, from the vault), cached until two minutes before expiry.

Status addresses are credentials too: stored sealed in `flow_asks.status_token`, never logged
or returned.

### Building the flows (templates)

Nothing here has been run in a real tenant. The steps follow Microsoft's documentation; check
the exact output names of the *wait for a response* action when you build it.

1. **Notify and ask** (one flow per Teams channel; Power Automate Premium for the HTTP trigger and
   Response):
   - Trigger *When an HTTP request is received*, method POST. Schema: an object with `foreman`,
     `mode`, `card` (object), `ask` (object). Copy the HTTP URL once saved.
   - *Condition* `triggerBody()?['mode']` is equal to `ask`:
     - **Yes:** Microsoft Teams *Post adaptive card and wait for a response* (post as Flow bot, in
       the channel; or *Post card in a chat* to `triggerBody()?['ask']?['recipient']`). Message:
       `string(triggerBody()?['card'])`. Update message: "Response sent to Foreman". Under
       Settings set the action's timeout to `triggerBody()?['ask']?['timeoutMinutes']` minutes
       (ISO 8601, e.g. `PT60M`). Then a *Response* with **Asynchronous response** on, status 200,
       body `{ "action": data.action, "answer": data.answer, "responder": { "name": responder
       displayName, "email": responder email, "aadObjectId": responder objectId } }`. On the
       timeout path (*Configure run after* → has timed out), a Response with
       `{ "action": "timeout" }`.
     - **No:** *Post card in a chat or channel* with `triggerBody()?['card']`, then a Response
       202.
2. **Notify only, no premium licence:** a Teams Workflows webhook (*When a Teams webhook request
   is received* → post card) used as a `teams` channel. It cannot ask.
3. **Agent action:** an HTTP trigger whose schema includes `input`, your actions reading
   `triggerBody()?['input']`, and a Response with what happened (asynchronous if it takes long).

Re-created flows get a new address. Microsoft moved HTTP and Teams webhook trigger addresses
from `logic.azure.com` in November 2025, so Foreman never checks the host of a flow address.

### Flows agents call (connections of kind `flow`)

See [run-engine.md](run-engine.md#connections-connectionsts). Presets: *Post to Teams*
(`mode: "post"`; Foreman builds the card from title, text, facts and an https link, so an agent
can never add buttons or inputs), *Ask a person in Teams* (`mode: "ask"`; the answer is the tool
result and decides nothing), and *Other Power Automate flow* (`mode: "action"`, inputs and
effect set by the person who registers it).

### Mock Power Automate

`MockPowerAutomate` stands in for Power Automate, in-process (FlowHub routes any address under
`<baseUrl>/mock/flow/` to it) and over HTTP at `/mock/flow/*`:

- `mockflows.create { name, kind: "teams" | "action", channel?, entra?, reply?, delaySeconds? }`
  returns a trigger address with a `sig`; a wrong `sig` is `401`, an Entra-only flow without a
  token is `401 MisMatchingOAuthClaims`, as Power Automate answers.
- A `teams` flow posts the card to `MockTeams` (`via: "flow"`); in `ask` mode the message carries
  `ask: { flowId, runId, answered }` and the trigger answers `202` with a signed status address.
- `mockteams.respond { messageId, action, answer?, userName }` presses a button: the card is
  replaced by its update message and the status address then returns the answer with the
  responder. One answer per card, as in Teams. Past `timeoutMinutes` it returns `timeout`.
- An `action` flow answers `reply` (default: an echo of its input), after `delaySeconds` through a
  `202` if given. `mockflows.list` shows each flow's recent calls and inputs.
- Its login answers any client id and secret, for the Entra path.

## Settings

`NotifySettings` (via `notify.settings()` / `notify.configure`): `ratePerMinute` per channel,
`agingMinutes`, and the digest (`digestEnabled`, `digestCron`, `digestTimezone`).

## Testing

- `notifyRetryDelaysMs` on `createForeman` shortens retries; tests pass `[5, 5]`.
- `flowPollMs` on `createForeman` shortens the checks of waiting asks; tests pass `[20, 60]`.
- `NotifyHubOptions.fetch` and `FlowHubOptions.fetch` let a test replace the HTTP client.
- Deliveries are asynchronous: `await notify.settled()` or poll before asserting.
- `mockteams.messages` returns what the preview received; flow cards are filed under the practice
  flow's `channel` name.
- To act on a card: `mockflows.create` → `channels.create { kind: "teams_flow", webhookUrl }` →
  a rule → an agent that asks → `mockteams.respond`, then poll until the run moves on.
