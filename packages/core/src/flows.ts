import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { MockHttpRequest, MockHttpResponse } from "./mockpowerplatform.ts";
import { toAdaptiveCard, type Channel, type MockTeams, type NotifyEvent, type NotifyHub } from "./notify.ts";
import type { Actor, Bus } from "./registry.ts";
import type { Approval } from "./schemas.ts";
import type { Store } from "./store.ts";
import type { Vault } from "./vault.ts";

// Teams is reached only through Power Automate cloud flows that Foreman calls. Nothing outside
// ever calls Foreman: a person's answer comes back as the reply to Foreman's own request, through
// the status address the flow's asynchronous Response hands out, which Foreman polls.

export const FlowSettings = z.object({
    /** Entra object ids of the people who may decide from Teams. Empty means anyone who can see the card. */
    approvers: z.array(z.string()).default([]),
    /** Entra sign-in for flows whose trigger only lets named users in ("Specific users in my tenant"). */
    tenantId: z.string().default(""),
    clientId: z.string().default(""),
    /** Vault secret holding the app's client secret. */
    secretName: z.string().default(""),
});
export type FlowSettings = z.infer<typeof FlowSettings>;

/** What Foreman sends to every flow. Version 1 of the contract in the notifications guide. */
export interface FlowRequest {
    foreman: 1;
    mode: "notify" | "ask" | "action";
    event?: Pick<NotifyEvent, "kind" | "severity" | "title" | "text" | "facts" | "links" | "path">;
    card?: unknown;
    ask?: { id: string; type: "approval" | "question"; recipient?: string; timeoutMinutes: number };
    input?: unknown;
}
/** What an ask flow's Response carries once a person has pressed a button, or its wait ran out. */
export interface FlowAnswer {
    action: "approve" | "deny" | "answer" | "timeout";
    answer?: string;
    responder?: { name?: string; email?: string; aadObjectId?: string };
}
export interface FlowReply {
    status: number;
    /** The status address of a flow that answered 202. A credential: never logged or shown. */
    location?: string;
    body: unknown;
}
export interface FlowAskRow {
    id: string;
    approvalId: string;
    channelId: string;
    state: "waiting" | "deciding" | "decided" | "settled" | "refused" | "timed_out" | "failed";
    detail: string | null;
    createdAt: string;
    updatedAt: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS flow_asks (id TEXT PRIMARY KEY, approval_id TEXT NOT NULL, channel_id TEXT NOT NULL, status_token TEXT NOT NULL, state TEXT NOT NULL, interval_ms INTEGER NOT NULL, next_poll_at INTEGER NOT NULL, detail TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS flow_asks_state ON flow_asks (state, next_poll_at);
`;
const FLOW_SCOPE = "https://service.flow.microsoft.com//.default";
const POLL_MS: [first: number, max: number] = [10_000, 60_000];
const clip = (s: string, n = 300) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Who decided an approval, in words for a Teams message. */
export function decidedBy(by: string | null | undefined): string {
    if (!by) return "someone";
    if (by.startsWith("teams:")) return by.slice(6).replace(/ · .*$/, "");
    if (by.startsWith("mcp:")) return `${by.slice(4)} (over MCP)`;
    if (by === "user:local") return "someone in Foreman";
    if (by.startsWith("system:")) return "Foreman";
    return by;
}

/** Why a flow call failed, in words a person can act on. */
function refusal(status: number, body: unknown): string {
    const message = (body as { error?: { message?: string } } | undefined)?.error?.message;
    const hint =
        status === 401 || status === 403
            ? " — check the address, and the trigger's “Who can trigger the flow” setting (an Entra-only flow needs Foreman's Entra sign-in)"
            : status === 404 || status === 410
              ? " — the flow may have been deleted or turned off, or its address changed"
              : status === 429
                ? " — Power Automate is limiting requests; try again later"
                : "";
    return `The flow answered ${status}${hint}${message ? `: ${clip(message, 200)}` : ""}`;
}

export interface FlowHubOptions {
    baseUrl: string;
    vault: Vault;
    teams: MockTeams;
    fetch?: typeof fetch;
    /** First and longest wait between checks of a waiting ask. Tests shorten them. */
    pollMs?: [number, number];
}
type Decider = (approvalId: string, approve: boolean, reason: string | undefined, actor: Actor) => Promise<unknown>;

/**
 * Calls Power Automate flows: notification cards, approvals and questions that wait in Teams for a
 * person, and flows that agents call as tools. Answers to asks are fetched by polling, so no
 * Microsoft service ever needs to reach Foreman.
 */
export class FlowHub {
    readonly mock: MockPowerAutomate;
    private token?: { value: string; until: number; key: string };
    private notify?: NotifyHub;
    private decide?: Decider;
    private timer?: ReturnType<typeof setInterval>;
    private ticking = false;
    private pollMs: [number, number];
    private doFetch: typeof fetch;

    constructor(
        private store: Store,
        private bus: Bus,
        private options: FlowHubOptions,
    ) {
        store.db.exec(SCHEMA);
        this.mock = new MockPowerAutomate(`${options.baseUrl}/mock/flow`, options.teams);
        this.pollMs = options.pollMs ?? POLL_MS;
        this.doFetch = options.fetch ?? fetch;
    }

    /** The hub posts follow-up notices through the notification channels, which exist after it. */
    setNotify(notify: NotifyHub) {
        this.notify = notify;
    }
    /** Decisions go through `approvals.decide`, so they are checked and audited like any other. */
    setDecider(decide: Decider) {
        this.decide = decide;
    }
    start() {
        // Approvals from a previous process were expired at boot; their asks have nothing left to wait for.
        for (const row of this.rows("waiting")) if (this.store.getApproval(row.approval_id)?.status !== "pending") this.setState(row.id, "settled", "Foreman restarted");
        this.bus.on("approval", this.onApproval);
        this.timer = setInterval(() => void this.tick(), Math.min(1000, this.pollMs[0]));
        this.timer.unref?.();
    }
    stop() {
        this.bus.off("approval", this.onApproval);
        clearInterval(this.timer);
    }

    settings(): FlowSettings {
        return FlowSettings.parse(this.store.getSetting("flows") ?? {});
    }
    configure(patch: Partial<FlowSettings>): FlowSettings {
        const next = FlowSettings.parse({ ...this.settings(), ...patch });
        if (next.secretName && !this.options.vault.has(next.secretName)) throw new Error(`Secret "${next.secretName}" does not exist; store the client secret first with secrets.set`);
        this.store.setSetting("flows", next);
        this.token = undefined;
        this.bus.emit("change", "notify");
        return next;
    }

    // ── calling a flow ────────────────────────────────────────────────────
    private isMock(url: string) {
        return url.startsWith(this.mock.origin + "/");
    }
    private send(url: string, init: RequestInit) {
        return this.isMock(url) ? this.mock.fetch(url, init) : this.doFetch(url, init);
    }

    /** A token for a flow that accepts only named Entra users. The practice flows have their own sign-in. */
    private async bearer(url: string): Promise<string> {
        const s = this.settings();
        const mock = this.isMock(url);
        const key = `${mock}:${s.tenantId}:${s.clientId}`;
        if (this.token?.key === key && this.token.until > Date.now()) return this.token.value;
        if (!mock && (!s.tenantId || !s.clientId || !s.secretName)) throw new Error("This flow needs Foreman's Entra sign-in: set the tenant, app id and client secret under Notifications → Power Automate (flows.configure)");
        const login = mock ? `${this.mock.origin}/login` : "https://login.microsoftonline.com";
        const body = new URLSearchParams({ grant_type: "client_credentials", client_id: mock ? s.clientId || "mock-foreman" : s.clientId, client_secret: mock ? "practice" : this.options.vault.use(s.secretName), scope: FLOW_SCOPE });
        const res = await this.send(`${login}/${encodeURIComponent(mock ? "practice" : s.tenantId)}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(), signal: AbortSignal.timeout(10_000) });
        const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
        if (!res.ok || !json.access_token) throw new Error(`Microsoft Entra refused Foreman's sign-in for flows (${res.status}${json.error_description ? `: ${json.error_description.split("\r")[0]}` : ""})`);
        this.token = { value: json.access_token, until: Date.now() + ((json.expires_in ?? 3600) - 120) * 1000, key };
        return json.access_token;
    }

    private async exchange(method: "POST" | "GET", url: string, body: unknown, entra: boolean, signal?: AbortSignal): Promise<FlowReply> {
        if (!/^https?:\/\//i.test(url)) throw new Error("The flow has no usable address — enter it again");
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (entra) headers.authorization = `Bearer ${await this.bearer(url)}`;
        let res: Response;
        try {
            res = await this.send(url, { method, headers, body: method === "POST" ? JSON.stringify(body) : undefined, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
        } catch (e) {
            if (signal?.aborted) throw e;
            throw new Error(`Could not reach the flow: ${e instanceof Error ? e.message : e}`);
        }
        const text = await res.text();
        let parsed: unknown = text;
        try {
            parsed = text ? JSON.parse(text) : null;
        } catch {
            /* a flow may answer with plain text */
        }
        if (res.status >= 400) throw new Error(refusal(res.status, parsed));
        return { status: res.status, location: res.headers.get("location") ?? undefined, body: parsed };
    }

    /** Start a flow. A 202 with a status address means it answers later (asynchronous Response). */
    call(url: string, request: FlowRequest, opts: { entra?: boolean; signal?: AbortSignal } = {}): Promise<FlowReply> {
        return this.exchange("POST", url, request, !!opts.entra, opts.signal);
    }
    /** Look at a flow's status address once: 202 while it runs, its Response when done. */
    check(statusUrl: string, opts: { entra?: boolean; signal?: AbortSignal } = {}): Promise<FlowReply> {
        return this.exchange("GET", statusUrl, undefined, !!opts.entra, opts.signal);
    }
    /** Keep checking a flow that answered 202 until it is done or `untilMs` passes. */
    async follow(reply: FlowReply, opts: { entra?: boolean; untilMs: number; signal?: AbortSignal }): Promise<FlowReply> {
        let interval = this.pollMs[0] / 5;
        while (reply.status === 202 && reply.location && Date.now() < opts.untilMs) {
            await new Promise<void>((resolve, reject) => {
                const t = setTimeout(resolve, Math.min(interval, Math.max(0, opts.untilMs - Date.now())));
                opts.signal?.addEventListener("abort", () => (clearTimeout(t), reject(opts.signal!.reason)), { once: true });
            });
            const next = await this.check(reply.location, opts);
            reply = { ...next, location: next.location ?? reply.location };
            interval = Math.min(interval * 1.5, this.pollMs[1]);
        }
        return reply;
    }

    // ── approvals and questions in Teams ──────────────────────────────────
    /** Post an approval or question to a flow channel and start waiting for the answer. */
    async ask(channel: Channel, entra: boolean, event: NotifyEvent) {
        const approval = this.store.getApproval(event.decision!.approvalId);
        if (!approval || approval.status !== "pending") return;
        const request: FlowRequest = {
            foreman: 1,
            mode: "ask",
            event: pickEvent(event),
            card: toAdaptiveCard(event, { submit: true }),
            ask: { id: approval.id, type: approval.kind === "question" ? "question" : "approval", timeoutMinutes: this.timeoutMinutes(approval) },
        };
        const reply = await this.call(channel.webhookUrl, request, { entra });
        if (reply.status === 200 && isAnswer(reply.body)) {
            // A flow that waited inside the request has already answered.
            const id = this.track(approval.id, channel.id, "");
            return void (await this.answer(id, reply.body));
        }
        if (!reply.location) throw new Error("The flow did not give a status address, so Foreman cannot get the answer. Turn on “Asynchronous response” in the flow's Response action");
        this.track(approval.id, channel.id, reply.location);
    }

    private timeoutMinutes(approval: Approval) {
        const run = this.store.getRun(approval.runId);
        const seconds = (run && this.store.getRevision(run.revisionId)?.spec.policy.approvalTimeoutSeconds) || 3600;
        return Math.max(1, Math.ceil(seconds / 60));
    }

    private seal = (s: string) => this.options.vault.seal(s);
    private unseal(s: string) {
        try {
            return this.options.vault.unseal(s);
        } catch {
            return "";
        }
    }
    private track(approvalId: string, channelId: string, statusUrl: string): string {
        const id = `fla_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const now = new Date().toISOString();
        this.store.db
            .prepare("INSERT INTO flow_asks (id, approval_id, channel_id, status_token, state, interval_ms, next_poll_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
            .run(id, approvalId, channelId, statusUrl ? this.seal(statusUrl) : "", "waiting", this.pollMs[0], Date.now() + this.pollMs[0], now, now);
        this.bus.emit("change", "notify");
        return id;
    }
    private rows(state: FlowAskRow["state"]) {
        return this.store.db.prepare("SELECT * FROM flow_asks WHERE state = ?").all(state) as any[];
    }
    private setState(id: string, state: FlowAskRow["state"], detail: string | null = null) {
        this.store.db.prepare("UPDATE flow_asks SET state = ?, detail = ?, updated_at = ? WHERE id = ?").run(state, detail, new Date().toISOString(), id);
        this.bus.emit("change", "notify");
    }
    listAsks(limit = 50): FlowAskRow[] {
        return (this.store.db.prepare("SELECT * FROM flow_asks ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as any[]).map((r) => ({ id: r.id, approvalId: r.approval_id, channelId: r.channel_id, state: r.state, detail: r.detail, createdAt: r.created_at, updatedAt: r.updated_at }));
    }

    /** Check every waiting ask that is due. One pass at a time. */
    async tick(now = Date.now()) {
        if (this.ticking) return;
        this.ticking = true;
        try {
            const due = this.store.db.prepare("SELECT * FROM flow_asks WHERE state = 'waiting' AND next_poll_at <= ?").all(now) as any[];
            for (const row of due) {
                const channel = this.notify?.getChannel(row.channel_id);
                if (!channel) {
                    this.setState(row.id, "failed", "The channel was deleted");
                    continue;
                }
                let reply: FlowReply;
                try {
                    reply = await this.check(this.unseal(row.status_token), { entra: this.notify!.channelEntra(channel.id) });
                } catch (e) {
                    const message = e instanceof Error ? e.message : String(e);
                    // A gone status address will not come back; anything else is tried again.
                    if (/answered (404|410)/.test(message)) this.setState(row.id, "failed", message);
                    else this.reschedule(row, message);
                    continue;
                }
                if (reply.status === 202) this.reschedule(row, null);
                else if (isAnswer(reply.body)) await this.answer(row.id, reply.body);
                else this.setState(row.id, "failed", "The flow finished without an answer Foreman understands. Its Response must carry action, answer and responder");
            }
        } finally {
            this.ticking = false;
        }
    }
    private reschedule(row: any, detail: string | null) {
        const interval = Math.min(Math.round(row.interval_ms * 1.5), this.pollMs[1]);
        this.store.db.prepare("UPDATE flow_asks SET interval_ms = ?, next_poll_at = ?, detail = ?, updated_at = ? WHERE id = ?").run(interval, Date.now() + interval, detail, new Date().toISOString(), row.id);
    }

    /** A person answered in Teams (or the flow's wait ran out). Decide through the capability, or say why not. */
    private async answer(askId: string, answer: FlowAnswer) {
        const row = this.store.db.prepare("SELECT * FROM flow_asks WHERE id = ?").get(askId) as any;
        if (!row || row.state !== "waiting") return;
        if (answer.action === "timeout") return this.setState(askId, "timed_out", "Nobody answered in Teams before the flow stopped waiting");
        const approval = this.store.getApproval(row.approval_id);
        const who = answer.responder?.name || answer.responder?.email || "Someone";
        const link = `${this.options.baseUrl}/#/runs/${approval?.runId ?? ""}`;
        if (!approval || approval.status !== "pending") {
            this.setState(askId, "settled", "Answered in Teams after it was settled");
            return this.notice(row.channel_id, `${who}'s answer came too late`, approval ? `It was already ${approval.status} by ${decidedBy(approval.decidedBy)}. Nothing was changed.` : "Foreman no longer knows this request.", link);
        }
        const { approvers } = this.settings();
        if (approvers.length && !approvers.includes(answer.responder?.aadObjectId ?? "")) {
            this.setState(askId, "refused", `${who} is not on the approver list`);
            return this.notice(row.channel_id, `${who} cannot decide this from Teams`, "Only the people on Foreman's approver list may decide from Teams. It is still waiting: decide in Foreman.", link);
        }
        const question = approval.kind === "question";
        const text = (answer.answer ?? "").trim();
        const fits = question ? answer.action === "answer" && !!text : answer.action === "approve" || answer.action === "deny";
        if (!fits) {
            this.setState(askId, "refused", question ? "No answer text" : `Unexpected action "${answer.action}"`);
            return this.notice(row.channel_id, "Foreman could not use that answer", question ? "No answer was given. The question is still waiting: answer it in Foreman." : "The card sent something other than Approve or Deny. It is still waiting: decide in Foreman.", link);
        }
        if (!this.decide) return this.setState(askId, "failed", "Foreman was not ready to take decisions");
        const actor: Actor = { kind: "teams", id: `${clip(who, 80)}${answer.responder?.aadObjectId ? ` · ${answer.responder.aadObjectId}` : ""}` };
        // Marked first, so the approval event this decision raises is not taken for a decision made elsewhere.
        this.setState(askId, "deciding");
        try {
            await this.decide(approval.id, answer.action !== "deny", question ? text : answer.action === "deny" ? "Denied in Teams" : undefined, actor);
            this.setState(askId, "decided");
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            this.setState(askId, "failed", message);
            this.notice(row.channel_id, "Foreman could not record the decision", message, link);
        }
    }

    /** Settled somewhere else (Foreman, MCP, another channel, the run ended): stop waiting and say so in Teams. */
    private onApproval = (approval: Approval) => {
        if (approval.status === "pending") return;
        const rows = this.store.db.prepare("SELECT * FROM flow_asks WHERE approval_id = ? AND state = 'waiting'").all(approval.id) as any[];
        for (const row of rows) {
            this.setState(row.id, "settled", `${approval.status} by ${approval.decidedBy ?? "unknown"}`);
            const outcome =
                approval.status === "expired"
                    ? "No longer waiting — the run ended or the wait ran out."
                    : approval.kind === "question"
                      ? approval.status === "approved"
                          ? `Answered by ${decidedBy(approval.decidedBy)}: ${clip(approval.reason ?? "", 300)}`
                          : `Declined by ${decidedBy(approval.decidedBy)}.`
                      : `${approval.status === "approved" ? "Approved" : "Denied"} by ${decidedBy(approval.decidedBy)}.`;
            this.notice(row.channel_id, `Settled: ${clip(approval.summary, 120)}`, `${outcome} The card above no longer counts.`, `${this.options.baseUrl}/#/runs/${approval.runId}`);
        }
    };

    private notice(channelId: string, title: string, text: string, url: string) {
        const channel = this.notify?.getChannel(channelId);
        if (!channel?.enabled) return;
        const event: NotifyEvent = { kind: "custom", severity: "info", title, text, facts: [], links: [{ title: "Open in Foreman", url }], path: "/notifications", dedupeKey: `flow:${randomUUID()}` };
        void this.notify!.deliver(channel, event).catch(() => {});
    }
}

const pickEvent = (e: NotifyEvent) => ({ kind: e.kind, severity: e.severity, title: e.title, text: e.text, facts: e.facts, links: e.links, path: e.path });
export const flowEvent = pickEvent;
const isAnswer = (body: unknown): body is FlowAnswer => !!body && typeof body === "object" && ["approve", "deny", "answer", "timeout"].includes((body as FlowAnswer).action);

// ── Mock Power Automate ────────────────────────────────────────────────────

export interface MockFlow {
    id: string;
    name: string;
    /** `teams` posts Foreman's cards and waits for answers; `action` is a flow agents call. */
    kind: "teams" | "action";
    sig: string;
    /** The Teams preview channel a teams flow posts to. */
    channel: string;
    /** Accept only an Entra token, as a trigger set to "Specific users in my tenant". */
    entra: boolean;
    /** What an action flow answers. Defaults to an echo of its input. */
    reply?: unknown;
    /** An action flow answers 202 and finishes after this long. */
    delayMs: number;
    calls: { at: string; mode: string; input: unknown }[];
}
interface MockRun {
    id: string;
    flowId: string;
    sig: string;
    response?: unknown;
    doneAt?: number;
    timeoutAt?: number;
}
const CARD = "application/vnd.microsoft.card.adaptive";
const flowError = (status: number, code: string, message: string): MockHttpResponse => ({ status, body: { error: { code, message } } });

/**
 * A stand-in for Power Automate: HTTP-triggered flows with signed addresses, asynchronous
 * responses with status addresses, a flow that posts to the Teams preview and waits for a button
 * press, and flows agents can call. Foreman reaches it in-process; `/mock/flow/*` serves it over HTTP.
 */
export class MockPowerAutomate {
    private flows = new Map<string, MockFlow>();
    private runs = new Map<string, MockRun>();
    private tokens = new Set<string>();

    constructor(
        readonly origin: string,
        private teams: MockTeams,
    ) {}

    create(input: { name: string; kind: "teams" | "action"; channel?: string; entra?: boolean; reply?: unknown; delaySeconds?: number }): { flow: MockFlow; url: string } {
        const id = randomUUID().replace(/-/g, "").slice(0, 16);
        const flow: MockFlow = { id, name: input.name, kind: input.kind, sig: randomUUID().replace(/-/g, ""), channel: input.channel || `flow-${id.slice(0, 6)}`, entra: !!input.entra, reply: input.reply, delayMs: (input.delaySeconds ?? 0) * 1000, calls: [] };
        this.flows.set(id, flow);
        return { flow, url: this.triggerUrl(flow) };
    }
    list(): Omit<MockFlow, "sig">[] {
        return [...this.flows.values()].map(({ sig: _hidden, ...f }) => f);
    }
    get(id: string) {
        return this.flows.get(id);
    }
    triggerUrl(flow: MockFlow, origin = this.origin) {
        return `${origin}/workflows/${flow.id}/triggers/manual/paths/invoke?api-version=1&sig=${flow.sig}`;
    }

    /** The mock as `fetch`: the same Request/Response path as the network, without the network. */
    fetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
        const url = new URL(String(input));
        const headers = Object.fromEntries(new Headers(init.headers).entries());
        let body: unknown;
        if (typeof init.body === "string" && init.body) body = /form-urlencoded/.test(headers["content-type"] ?? "") ? Object.fromEntries(new URLSearchParams(init.body)) : JSON.parse(init.body);
        const res = this.handle({ method: (init.method ?? "GET").toUpperCase(), origin: this.origin, path: url.pathname.slice(new URL(this.origin).pathname.length), query: url.searchParams, headers, body });
        const hasBody = res.body !== undefined && res.status !== 204;
        return new Response(hasBody ? JSON.stringify(res.body) : null, { status: res.status, headers: { ...(hasBody ? { "content-type": "application/json" } : {}), ...res.headers } });
    };

    handle(req: MockHttpRequest): MockHttpResponse {
        const login = /^\/login\/[^/]+\/oauth2\/v2\.0\/token$/.exec(req.path);
        if (login && req.method === "POST") {
            const b = (req.body ?? {}) as Record<string, string>;
            if (!b.client_id || !b.client_secret) return { status: 401, body: { error: "invalid_client", error_description: "Mock Power Automate: give a client id and secret" } };
            const token = `mockflow-${randomUUID()}`;
            this.tokens.add(token);
            return { status: 200, body: { access_token: token, expires_in: 3600, token_type: "Bearer" } };
        }
        const trigger = /^\/workflows\/([^/]+)\/triggers\/manual\/paths\/invoke$/.exec(req.path);
        if (trigger && req.method === "POST") return this.invoke(trigger[1]!, req);
        const status = /^\/workflows\/([^/]+)\/runs\/([^/]+)\/response$/.exec(req.path);
        if (status && req.method === "GET") return this.status(status[1]!, status[2]!, req);
        return flowError(404, "NotFound", "Mock Power Automate has no such address");
    }

    private authorised(flow: MockFlow, req: MockHttpRequest): MockHttpResponse | null {
        if (req.query.get("sig") !== flow.sig) return flowError(401, "DirectApiInvalidAuthorizationSignature", "The provided signature is not valid for this flow");
        if (flow.entra && !this.tokens.has((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""))) return flowError(401, "MisMatchingOAuthClaims", "One or more claims either missing or does not match with the open authentication access control policy");
        return null;
    }

    private invoke(flowId: string, req: MockHttpRequest): MockHttpResponse {
        const flow = this.flows.get(flowId);
        if (!flow) return flowError(404, "WorkflowNotFound", "The flow does not exist or is turned off");
        const denied = this.authorised(flow, req);
        if (denied) return denied;
        const body = (req.body ?? {}) as FlowRequest;
        if (body.foreman !== 1 || !["notify", "ask", "action"].includes(body.mode)) return flowError(400, "InvalidRequestContent", "The request body does not match the trigger's schema");
        flow.calls.push({ at: new Date().toISOString(), mode: body.mode, input: body.mode === "action" ? body.input : undefined });
        if (flow.calls.length > 50) flow.calls.shift();
        const run: MockRun = { id: randomUUID().replace(/-/g, "").slice(0, 16), flowId, sig: randomUUID().replace(/-/g, "") };
        const accepted = (): MockHttpResponse => {
            this.runs.set(run.id, run);
            return { status: 202, headers: { location: `${req.origin}/workflows/${flowId}/runs/${run.id}/response?sig=${run.sig}`, "retry-after": "10" }, body: {} };
        };
        if (flow.kind === "teams") {
            if (body.mode === "action") return flowError(400, "InvalidRequestContent", "This flow posts to Teams; send mode notify or ask");
            if (!body.card) return flowError(400, "InvalidRequestContent", "No card to post");
            const message = this.teams.post(flow.channel, { type: "message", attachments: [{ contentType: CARD, contentUrl: null, content: body.card }] }, "flow");
            if (body.mode === "notify") return { status: 202, body: {} };
            message.ask = { flowId, runId: run.id, answered: false };
            run.timeoutAt = Date.now() + (body.ask?.timeoutMinutes ?? 60) * 60_000;
            return accepted();
        }
        if (body.mode !== "action") return flowError(400, "InvalidRequestContent", "This flow takes mode action");
        const response = flow.reply ?? { ok: true, message: `Practice flow “${flow.name}” ran`, received: body.input ?? null };
        if (!flow.delayMs) return { status: 200, body: response };
        run.response = response;
        run.doneAt = Date.now() + flow.delayMs;
        return accepted();
    }

    private status(flowId: string, runId: string, req: MockHttpRequest): MockHttpResponse {
        const run = this.runs.get(runId);
        const flow = this.flows.get(flowId);
        if (!run || !flow || run.flowId !== flowId) return flowError(404, "WorkflowRunNotFound", "No such run");
        if (req.query.get("sig") !== run.sig) return flowError(401, "DirectApiInvalidAuthorizationSignature", "The provided signature is not valid for this run");
        if (run.timeoutAt && run.response === undefined && Date.now() > run.timeoutAt) run.response = { action: "timeout" };
        const done = run.response !== undefined && (!run.doneAt || Date.now() >= run.doneAt);
        return done ? { status: 200, body: run.response } : { status: 202, headers: { location: `${req.origin}/workflows/${flowId}/runs/${runId}/response?sig=${run.sig}`, "retry-after": "10" }, body: {} };
    }

    /**
     * Press a button on a waiting card in the Teams preview, as the named person. Like Power
     * Automate, the card is replaced by its update message and the flow's Response carries the answer.
     */
    respond(messageId: string, action: string, answer: string | undefined, user: { name: string; email?: string; aadObjectId: string }) {
        const message = this.teams.get(messageId);
        if (!message?.ask) throw new Error(`Message ${messageId} is not a card waiting for an answer`);
        if (message.ask.answered) throw new Error("This card was answered already; a card that waits for a response takes one answer");
        const card = (message.payload as any).attachments?.[0]?.content;
        if (!(card?.actions ?? []).some((a: any) => a.type === "Action.Submit" && a.data?.action === action)) throw new Error(`The card has no "${action}" button`);
        const text = (answer ?? "").trim();
        if (action === "answer" && !text) throw new Error("Write an answer first.");
        const run = this.runs.get(message.ask.runId);
        if (!run) throw new Error("The flow run behind this card is gone");
        run.response = { action, ...(action === "answer" ? { answer: text } : {}), responder: { name: user.name, email: user.email ?? `${user.name.toLowerCase().replace(/[^a-z]+/g, ".")}@contoso.test`, aadObjectId: user.aadObjectId } };
        message.ask.answered = true;
        this.teams.update(messageId, { type: "message", attachments: [{ contentType: CARD, contentUrl: null, content: { type: "AdaptiveCard", version: "1.4", body: [...(card.body ?? []).filter((el: any) => el.type !== "Input.Text"), { type: "TextBlock", text: `${user.name} responded. Foreman records the decision.`, weight: "Bolder", wrap: true, spacing: "Medium" }], actions: [] } }] });
        return { sent: true };
    }
}
