import { evaluatePolicy } from "./policy.ts";
import type { Actor, Bus } from "./registry.ts";
import { actorLabel } from "./registry.ts";
import type { AuthorizeRequest, RuntimeAdapter } from "./runtime.ts";
import { TERMINAL_STATUSES, type Approval, type Run, type RunUsage } from "./schemas.ts";
import type { Store } from "./store.ts";
import type { JiraClient } from "./jira.ts";
import type { PowerPlatformHub } from "./powerplatform.ts";
import { FOREMAN_TOOLS, foremanTool, toolEnabled, toolInfo, type Prepared, type ToolContext } from "./tools.ts";
import { z } from "zod";
import { cliDecision, flowDecision, runProgram, splitArgs, unsafeArgs, type ConnectionHub, type CliTool, type FlowField, type FlowTool } from "./connections.ts";
import type { ToolInfo } from "./tools.ts";
import { flowEvent, type FlowHub, type FlowRequest } from "./flows.ts";
import { toAdaptiveCard, type NotifyEvent } from "./notify.ts";
import { randomUUID } from "node:crypto";

/** How a connected command-line tool is offered to the model. */
function cliToolInfo(t: CliTool): ToolInfo {
    const c = t.connection;
    const command = c.cli!.command;
    const allowed = c.rules.allow.length ? ` Allowed without asking: ${c.rules.allow.join("; ")}.` : "";
    const refused = c.rules.deny.length ? ` Always refused: ${c.rules.deny.join("; ")}.` : "";
    return {
        name: t.name,
        title: c.name,
        description: `Run ${command} (${c.name}). Give the arguments as one line, as you would type them after "${command}". One command per call: no pipes, redirects or chaining. Other commands wait for a person's approval.${allowed}${refused}`,
        kind: "custom-tool",
        group: "connection",
        parameters: { type: "object", properties: { args: { type: "string", description: `Arguments after "${command}", e.g. "${c.cli!.testArgs.join(" ")}"` } }, required: ["args"] },
        example: { args: c.cli!.testArgs.join(" ") },
    };
}

/** What an agent fills in when it calls a flow, by the flow's mode. */
function flowParameters(t: FlowTool): Record<string, unknown> {
    const f = t.connection.flow!;
    if (f.mode === "post")
        return {
            type: "object",
            properties: {
                title: { type: "string", description: "One line: what happened or what people should know" },
                text: { type: "string", description: "One or two sentences" },
                facts: { type: "object", additionalProperties: { type: "string" }, description: "Label → value pairs shown as a table, e.g. {\"Ticket\": \"OPS-12\"}" },
                link: { type: "string", description: "An https address people can open" },
            },
            required: ["title"],
        };
    if (f.mode === "ask")
        return {
            type: "object",
            properties: { question: { type: "string", description: "One clear question" }, recipient: { type: "string", description: "Email of the person to ask. Leave out to ask in the flow's channel" } },
            required: ["question"],
        };
    return { type: "object", properties: Object.fromEntries(f.inputs.map((i) => [i.name, { type: i.type, ...(i.description ? { description: i.description } : {}) }])), required: f.inputs.filter((i) => i.required).map((i) => i.name) };
}

/** How a connected Power Automate flow is offered to the model. */
function flowToolInfo(t: FlowTool): ToolInfo {
    const c = t.connection;
    const f = c.flow!;
    const what =
        f.mode === "post"
            ? `Post a message to Teams through the “${c.name}” flow. Foreman builds the card from your title, text, facts and link.`
            : f.mode === "ask"
              ? `Ask a person a question in Teams through the “${c.name}” flow and wait for the answer. The answer is information, not an approval.`
              : `Run the Power Automate flow “${c.name}”.${c.description ? ` ${c.description}.` : ""}`;
    const example = f.mode === "post" ? { title: "Simulated update", text: "Posted by the simulator." } : f.mode === "ask" ? { question: "Is the change window still tonight?" } : Object.fromEntries(f.inputs.map((i) => [i.name, i.type === "number" ? 1 : i.type === "boolean" ? true : `Simulated ${i.name}`]));
    return { name: t.name, title: c.name, description: `${what} ${f.effect === "read" ? "It changes nothing." : f.effect === "destructive" ? "It deletes or overwrites something." : "It may wait for a person's approval."}`, kind: f.effect === "read" ? "read" : f.effect === "destructive" ? "destructive" : "custom-tool", group: "connection", parameters: flowParameters(t), example };
}

/** The deliberately small checks an agent's arguments for a flow get: an object, required fields present, plain types right. */
function checkFlowArgs(fields: FlowField[], args: unknown): string | null {
    if (!args || typeof args !== "object" || Array.isArray(args)) return "Give the inputs as an object";
    const a = args as Record<string, unknown>;
    for (const f of fields) {
        if (a[f.name] === undefined || a[f.name] === null || a[f.name] === "") {
            if (f.required) return `Missing “${f.name}”`;
            continue;
        }
        if (typeof a[f.name] !== f.type) return `“${f.name}” must be a ${f.type}`;
    }
    const known = new Set(fields.map((f) => f.name));
    const extra = Object.keys(a).filter((k) => !known.has(k));
    return extra.length ? `Unknown input${extra.length > 1 ? "s" : ""}: ${extra.join(", ")}. This flow takes ${fields.map((f) => f.name).join(", ") || "nothing"}` : null;
}

const fillSummary = (template: string, args: Record<string, unknown>) => template.replace(/\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g, (_m, k: string) => String(args[k] ?? "").slice(0, 80));
const asText = (body: unknown) => (typeof body === "string" ? body : JSON.stringify(body ?? null, null, 1));

export interface EngineOptions {
    concurrency: number;
    /** Removes vault values from anything about to be recorded. */
    scrub?: <T>(data: T) => T;
    resolveSecrets?: (text: string) => string;
    /** Applies an agent's connections (MCP servers, command-line tools, Jira) to its spec for a run. */
    connections?: ConnectionHub;
}

interface Active {
    abort: AbortController;
    cancelledBy?: string;
    timedOut?: boolean;
}

/**
 * Runs agents: a durable queue with a global concurrency limit, per-run timeouts, the policy and
 * approval path, usage accounting and the append-only trace.
 */
export class Engine {
    private queue: string[] = [];
    private active = new Map<string, Active>();
    private pendingApprovals = new Map<string, (approved: boolean, reason: string) => void>();
    private idleWaiters: (() => void)[] = [];

    constructor(
        private store: Store,
        private bus: Bus,
        private runtimes: Record<string, RuntimeAdapter>,
        private opts: EngineOptions = { concurrency: 4 },
    ) {}

    private toolHost?: ToolHost;
    /** What Foreman's own agent tools act on. Set once the work queue exists. */
    setToolHost(host: ToolHost) {
        this.toolHost = host;
    }

    /** Call once at boot: fail anything a previous process left mid-flight and re-queue the rest. */
    recover() {
        for (const run of this.store.listRuns({ status: ["running", "waiting_approval"], limit: 500 })) {
            this.store.appendEvent(run.id, "foreman.run_interrupted", { reason: "Server restarted while the run was in flight" });
            this.store.updateRun(run.id, { status: "failed", error: "Interrupted by a server restart", finishedAt: new Date().toISOString() });
        }
        for (const approval of this.store.listApprovals({ status: "pending", limit: 500 })) {
            this.store.decideApproval(approval.id, "expired", "system:recover", "Server restarted");
        }
        for (const run of this.store.listRuns({ status: ["queued"], limit: 500 }).reverse()) this.queue.push(run.id);
        this.pump();
    }

    enqueue(run: Run) {
        this.store.appendEvent(run.id, "foreman.run_queued", { source: run.source, revisionNumber: run.revisionNumber });
        this.queue.push(run.id);
        this.bus.emit("run", run);
        this.pump();
    }

    cancel(runId: string, actor: Actor): Run {
        const run = this.store.getRun(runId);
        if (!run) throw new Error(`Run ${runId} not found`);
        if (TERMINAL_STATUSES.includes(run.status)) return run;
        const active = this.active.get(runId);
        if (active) {
            active.cancelledBy = actorLabel(actor);
            active.abort.abort();
            return this.store.getRun(runId)!;
        }
        this.queue = this.queue.filter((id) => id !== runId);
        this.store.appendEvent(runId, "foreman.run_cancelled", { by: actorLabel(actor) });
        const updated = this.store.updateRun(runId, { status: "cancelled", finishedAt: new Date().toISOString() });
        this.bus.emit("run", updated);
        return updated;
    }

    decideApproval(approvalId: string, approved: boolean, actor: Actor, reason?: string): Approval {
        const approval = this.store.decideApproval(approvalId, approved ? "approved" : "denied", actorLabel(actor), reason);
        this.bus.emit("approval", approval);
        this.pendingApprovals.get(approvalId)?.(approved, reason ?? (approved ? "Approved" : "Denied") + ` by ${actorLabel(actor)}`);
        return approval;
    }

    /** Resolves when nothing is queued or running. Used by tests and graceful shutdown. */
    whenIdle(): Promise<void> {
        if (!this.queue.length && !this.active.size) return Promise.resolve();
        return new Promise((resolve) => this.idleWaiters.push(resolve));
    }

    stats() {
        return { queued: this.queue.length, running: this.active.size, concurrency: this.opts.concurrency };
    }

    private pump() {
        while (this.active.size < this.opts.concurrency && this.queue.length) {
            const runId = this.queue.shift()!;
            const state: Active = { abort: new AbortController() };
            this.active.set(runId, state);
            void this.execute(runId, state).finally(() => {
                this.active.delete(runId);
                this.pump();
                if (!this.queue.length && !this.active.size) this.idleWaiters.splice(0).forEach((w) => w());
            });
        }
    }

    /**
     * A connected Power Automate flow: arguments checked, guardrails asked (the connection's own
     * rules as the fallback), then the flow is called. The agent never sees the flow's address.
     */
    private async runFlow(tool: FlowTool, args: unknown, ctx: { run: Run; authorize: (r: AuthorizeRequest) => Promise<{ allowed: boolean; reason: string }>; signal: AbortSignal; approvalTimeoutMs: number }): Promise<{ ok: boolean; content: string }> {
        const { connection } = tool;
        const f = connection.flow!;
        const flows = this.toolHost?.flows();
        if (!flows) return { ok: false, content: "Power Automate flows are not available on this server" };
        const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
        const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
        let request: FlowRequest;
        let summary: string;
        if (f.mode === "post") {
            const title = str(a.title, 200);
            if (!title) return { ok: false, content: "Give a title" };
            const link = str(a.link, 2000);
            if (link && !/^https:\/\//i.test(link)) return { ok: false, content: "The link must be an https address" };
            const facts = a.facts && typeof a.facts === "object" && !Array.isArray(a.facts) ? Object.entries(a.facts as Record<string, unknown>).slice(0, 12).map(([k, v]) => [k.slice(0, 60), String(v).slice(0, 300)] as [string, string]) : [];
            const agent = this.toolHost?.agentName(ctx.run.agentId) ?? ctx.run.agentId;
            // The card is Foreman's: the agent's words go into text blocks, never into actions or inputs.
            const event: NotifyEvent = { kind: "custom", severity: "info", title, text: str(a.text, 2000), facts: [...facts, ["From", agent]], links: link ? [{ title: "Open link", url: link }] : [], path: `/runs/${ctx.run.id}`, dedupeKey: `flowtool:${randomUUID()}` };
            request = { foreman: 1, mode: "notify", event: flowEvent(event), card: toAdaptiveCard(event) };
            summary = `${connection.name}: post “${title.slice(0, 120)}”`;
        } else if (f.mode === "ask") {
            const question = str(a.question, 2000);
            if (question.length < 3) return { ok: false, content: "Ask one clear question" };
            const recipient = str(a.recipient, 200);
            if (recipient && !/^[^@\s]+@[^@\s]+$/.test(recipient)) return { ok: false, content: "recipient must be an email address" };
            const agent = this.toolHost?.agentName(ctx.run.agentId) ?? ctx.run.agentId;
            const event: NotifyEvent = { kind: "question_asked", severity: "warning", title: `${agent} has a question`, text: question, facts: [["Agent", agent]], links: [], path: `/runs/${ctx.run.id}`, dedupeKey: `flowtool:${randomUUID()}`, decision: { approvalId: `flq_${randomUUID().replace(/-/g, "").slice(0, 12)}`, question: true } };
            request = { foreman: 1, mode: "ask", event: flowEvent(event), card: toAdaptiveCard(event, { submit: true }), ask: { id: event.decision!.approvalId, type: "question", ...(recipient ? { recipient } : {}), timeoutMinutes: Math.max(1, Math.ceil(ctx.approvalTimeoutMs / 60_000)) } };
            summary = `${connection.name}: ask ${recipient || "the channel"} “${question.slice(0, 120)}”`;
        } else {
            const bad = checkFlowArgs(f.inputs, a);
            if (bad) return { ok: false, content: bad };
            request = { foreman: 1, mode: "action", input: a };
            summary = `${connection.name}: ${f.summary ? fillSummary(f.summary, a) : JSON.stringify(a).slice(0, 160)}`;
        }
        const kind = f.effect === "read" ? "read" : f.effect === "destructive" ? "destructive" : "custom-tool";
        const verdict = await ctx.authorize({ kind, toolName: tool.name, summary: summary.slice(0, 300), request: { toolName: tool.name, connection: connection.name, arguments: a }, fallback: flowDecision(connection, tool.name) });
        if (!verdict.allowed) return { ok: false, content: `Permission denied: ${verdict.reason}` };
        const scrub = this.opts.scrub ?? (<T,>(d: T) => d);
        try {
            const url = (this.opts.resolveSecrets ?? ((t: string) => t))(`{{secret:${f.urlSecret}}}`);
            const first = await flows.call(url, request, { entra: f.entra, signal: ctx.signal });
            const waitMs = f.mode === "ask" ? ctx.approvalTimeoutMs : f.waitSeconds * 1000;
            const reply = await flows.follow(first, { entra: f.entra, untilMs: Date.now() + waitMs, signal: ctx.signal });
            if (reply.status === 202) return { ok: true, content: f.mode === "ask" ? "Nobody answered in Teams in time." : `The flow accepted the request and is still running after ${f.waitSeconds}s. Foreman did not wait for its result.` };
            if (f.mode === "ask") {
                const answer = reply.body as { action?: string; answer?: string; responder?: { name?: string; email?: string } } | null;
                if (answer?.action !== "answer" || !answer.answer?.trim()) return { ok: false, content: answer?.action === "timeout" ? "Nobody answered in Teams in time." : "The flow ended without an answer." };
                return { ok: true, content: scrub(`${answer.responder?.name ?? answer.responder?.email ?? "Someone"} answered: ${answer.answer.trim()}`).slice(0, 8000) };
            }
            if (f.mode === "post") return { ok: true, content: "Posted to Teams." };
            const text = scrub(asText(reply.body));
            return { ok: true, content: text.length > 8000 ? `${text.slice(0, 8000)}\n… (cut)` : text || "The flow finished." };
        } catch (e) {
            return { ok: false, content: scrub(e instanceof Error ? e.message : String(e)) };
        }
    }

    /** A connected command-line tool: checked against the connection's rules and the agent's guardrails, then run without a shell. */
    private async runCli(tool: CliTool, args: unknown, authorize: (r: AuthorizeRequest) => Promise<{ allowed: boolean; reason: string }>, signal: AbortSignal): Promise<{ ok: boolean; content: string }> {
        const { connection } = tool;
        const { command, env, timeoutSeconds } = connection.cli!;
        const line = typeof (args as { args?: unknown })?.args === "string" ? (args as { args: string }).args : "";
        const argv = splitArgs(line);
        // Agents often repeat the program name; the tool already knows it.
        if (argv[0]?.toLowerCase() === command.toLowerCase()) argv.shift();
        const shown = [command, ...argv].join(" ");
        const unsafe = unsafeArgs(argv);
        if (unsafe) return { ok: false, content: unsafe };
        const verdict = await authorize({ kind: "shell", toolName: tool.name, summary: `${connection.name}: ${shown}`.slice(0, 200), request: { toolName: tool.name, command, args: argv }, fallback: cliDecision(connection.rules, [command, ...argv]) });
        if (!verdict.allowed) return { ok: false, content: `Permission denied: ${verdict.reason}` };
        const resolve = this.opts.resolveSecrets ?? ((text: string) => text);
        const scrub = this.opts.scrub ?? (<T,>(d: T) => d);
        try {
            const filled = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, resolve(this.opts.connections!.localise(connection, v))]));
            const result = await runProgram(command, argv, { env: filled, timeoutSeconds, signal });
            const head = result.timedOut ? `Stopped after ${timeoutSeconds}s.` : `Exit code ${result.exitCode}.`;
            return { ok: !result.timedOut && result.exitCode === 0, content: scrub(`${head}\n${result.output}`.trim()) };
        } catch (e) {
            return { ok: false, content: e instanceof Error ? e.message : String(e) };
        }
    }

    private async execute(runId: string, state: Active) {
        const { store, bus } = this;
        let run = store.getRun(runId)!;
        const revision = store.getRevision(run.revisionId);
        const usage: RunUsage = { ...run.usage };
        const scrub = this.opts.scrub ?? (<T>(d: T) => d);
        const emit = (type: string, raw: unknown) => {
            const data = scrub(raw);
            // Persist usage as it accrues so a live run shows its spend, not only a finished one.
            if (accumulateUsage(usage, type, data)) store.updateRun(runId, { usage });
            bus.emit("event", store.appendEvent(runId, type, data));
        };
        const setStatus = (patch: Parameters<Store["updateRun"]>[1]) => {
            run = store.updateRun(runId, { ...patch, usage });
            bus.emit("run", run);
        };
        const finish = (status: "succeeded" | "failed" | "cancelled", patch: { output?: string; error?: string } = {}) => {
            patch = scrub(patch);
            emit(`foreman.run_${status}`, patch.error ? { error: patch.error } : {});
            setStatus({ status, ...patch, finishedAt: new Date().toISOString() });
        };

        if (!revision) return finish("failed", { error: `Revision ${run.revisionId} no longer exists` });
        const applied = this.opts.connections ? this.opts.connections.apply(revision.spec) : { spec: revision.spec, cliTools: [] as CliTool[], flowTools: [] as FlowTool[], used: [], missing: [] as string[] };
        const spec = applied.spec;
        const runtime = this.runtimes[spec.runtime];
        if (!runtime) return finish("failed", { error: `Runtime "${spec.runtime}" is not available on this server` });

        setStatus({ status: "running", startedAt: new Date().toISOString() });
        emit("foreman.run_started", { runtime: runtime.name, model: spec.model, autonomy: spec.policy.autonomy, budget: spec.budget, ...(applied.used.length ? { connections: applied.used.map((c) => c.name) } : {}), ...(applied.missing.length ? { missingConnections: applied.missing } : {}) });
        const timer = setTimeout(() => {
            state.timedOut = true;
            state.abort.abort();
        }, spec.budget.timeoutSeconds * 1000);

        const authorize = async (request: AuthorizeRequest) => {
            const decision = evaluatePolicy(spec.policy, request);
            if (decision.action !== "ask") {
                emit("foreman.policy_decision", { kind: request.kind, toolName: request.toolName, summary: request.summary, ...(request.targets?.length ? { targets: request.targets } : {}), ...decision });
                return { allowed: decision.action === "allow", reason: decision.reason };
            }
            const approval = store.createApproval({ runId, agentId: run.agentId, kind: request.kind, toolName: request.toolName, summary: request.summary, request: request.request });
            emit("foreman.approval_requested", { approvalId: approval.id, kind: request.kind, toolName: request.toolName, summary: request.summary, reason: decision.reason, ...(request.targets?.length ? { targets: request.targets } : {}) });
            setStatus({ status: "waiting_approval" });
            bus.emit("approval", approval);
            const verdict = await this.waitForApproval(approval.id, spec.policy.approvalTimeoutSeconds * 1000, state.abort.signal);
            emit("foreman.approval_decided", { approvalId: approval.id, ...verdict });
            if (!state.abort.signal.aborted) setStatus({ status: "running" });
            return verdict;
        };

        // A question is an approval that carries text back: same waiting state, same timeout.
        const ask = async (question: string): Promise<string | null> => {
            const approval = store.createApproval({ runId, agentId: run.agentId, kind: "question", toolName: "ask_for_info", summary: question, request: { question } });
            emit("foreman.question_asked", { approvalId: approval.id, question });
            setStatus({ status: "waiting_approval" });
            bus.emit("approval", approval);
            const verdict = await this.waitForApproval(approval.id, spec.policy.approvalTimeoutSeconds * 1000, state.abort.signal);
            emit("foreman.question_answered", { approvalId: approval.id, answered: verdict.allowed, answer: verdict.allowed ? verdict.reason : null, reason: verdict.allowed ? undefined : verdict.reason });
            if (!state.abort.signal.aborted) setStatus({ status: "running" });
            return verdict.allowed ? verdict.reason : null;
        };
        const tools = {
            available: [...FOREMAN_TOOLS.filter((t) => toolEnabled(t, spec.tools)).map(toolInfo), ...applied.cliTools.map(cliToolInfo), ...applied.flowTools.map(flowToolInfo)],
            call: async (name: string, args: unknown): Promise<{ ok: boolean; content: string }> => {
                const cli = applied.cliTools.find((t) => t.name === name);
                if (cli) return this.runCli(cli, args, authorize, state.abort.signal);
                const flow = applied.flowTools.find((t) => t.name === name);
                if (flow) return this.runFlow(flow, args, { run, authorize, signal: state.abort.signal, approvalTimeoutMs: spec.policy.approvalTimeoutSeconds * 1000 });
                const tool = foremanTool(name);
                if (!tool) return { ok: false, content: `Unknown tool "${name}"` };
                if (!toolEnabled(tool, spec.tools)) return { ok: false, content: `${name} is not switched on for this agent` };
                const parsed = tool.input.safeParse(args ?? {});
                if (!parsed.success) return { ok: false, content: `Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}` };
                const host = this.toolHost;
                if (!host) return { ok: false, content: "Foreman tools are not available on this server" };
                const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
                const ctx: ToolContext = { run, spec, signal: state.abort.signal, emit, ask, jira: () => host.jira(), powerPlatform: () => host.powerPlatform() };
                // A tool looks up what it acts on first, so the guardrails can judge the real target
                // and so a protected one is refused before anybody is asked.
                let prepared: Prepared = {};
                if (tool.prepare) {
                    try {
                        prepared = await tool.prepare(ctx, parsed.data);
                    } catch (e) {
                        return { ok: false, content: message(e) };
                    }
                }
                const summary = `${tool.title} — ${prepared.summary ?? tool.summary(parsed.data)}`.slice(0, 300);
                if (prepared.refuse) {
                    emit("foreman.policy_decision", { kind: tool.kind, toolName: tool.name, summary, ...(prepared.targets?.length ? { targets: prepared.targets } : {}), action: "deny", reason: prepared.refuse });
                    return { ok: false, content: `Refused: ${prepared.refuse}` };
                }
                if (tool.kind !== "internal") {
                    const verdict = await authorize({ kind: tool.kind, toolName: tool.name, targets: prepared.targets, summary, request: { toolName: tool.name, arguments: parsed.data, ...(prepared.targets?.length ? { targets: prepared.targets } : {}) } });
                    if (!verdict.allowed) return { ok: false, content: `Permission denied: ${verdict.reason}` };
                }
                try {
                    return { ok: true, content: await tool.handler({ ...ctx, prepared: prepared.data }, parsed.data) };
                } catch (e) {
                    return { ok: false, content: message(e) };
                }
            },
        };

        try {
            const result = await runtime.execute({ run, spec, signal: state.abort.signal, emit, authorize, tools, resolveSecrets: this.opts.resolveSecrets ?? ((text) => text) });
            state.abort.signal.throwIfAborted();
            if (result.sessionId) store.updateRun(runId, { sessionId: result.sessionId });
            const mismatch = spec.outputSchema ? checkResultShape(result.output, spec.outputSchema) : null;
            result.output = scrub(result.output);
            if (mismatch) {
                store.updateRun(runId, { output: result.output });
                return finish("failed", { error: `Result does not match the agent's result shape: ${mismatch}` });
            }
            finish("succeeded", { output: result.output });
        } catch (e) {
            if (state.cancelledBy) {
                emit("foreman.run_cancel_requested", { by: state.cancelledBy });
                finish("cancelled");
            } else if (state.timedOut) {
                finish("failed", { error: `Timed out after ${spec.budget.timeoutSeconds}s (budget.timeoutSeconds)` });
            } else {
                finish("failed", { error: e instanceof Error ? e.message : String(e) });
            }
        } finally {
            clearTimeout(timer);
            for (const approval of store.listApprovals({ status: "pending", runId })) {
                bus.emit("approval", store.decideApproval(approval.id, "expired", "system:engine", "Run ended"));
            }
        }
    }

    private waitForApproval(approvalId: string, timeoutMs: number, signal: AbortSignal): Promise<{ allowed: boolean; reason: string }> {
        return new Promise((resolve) => {
            const done = (allowed: boolean, reason: string) => {
                clearTimeout(timer);
                signal.removeEventListener("abort", onAbort);
                this.pendingApprovals.delete(approvalId);
                resolve({ allowed, reason });
            };
            const expire = (reason: string) => {
                try {
                    this.bus.emit("approval", this.store.decideApproval(approvalId, "expired", "system:engine", reason));
                } catch {
                    /* already decided */
                }
                done(false, reason);
            };
            const onAbort = () => expire("Run was stopped while waiting for approval");
            const timer = setTimeout(() => expire("Approval timed out"), timeoutMs);
            signal.addEventListener("abort", onAbort, { once: true });
            this.pendingApprovals.set(approvalId, done);
        });
    }
}

/** What Foreman's own agent tools act on. */
export interface ToolHost {
    jira(): JiraClient;
    powerPlatform(): PowerPlatformHub;
    flows(): FlowHub;
    agentName(agentId: string): string | undefined;
}

/** A deliberately small check: valid JSON, right top-level type, required keys present. */
export function checkResultShape(output: string, schema: Record<string, unknown>): string | null {
    let value: unknown;
    try {
        value = JSON.parse(output);
    } catch {
        return "it is not valid JSON";
    }
    if (schema.type === "object") {
        if (!value || typeof value !== "object" || Array.isArray(value)) return "expected a JSON object";
        const missing = ((schema.required as string[] | undefined) ?? []).filter((key) => !(key in (value as object)));
        if (missing.length) return `missing required field${missing.length > 1 ? "s" : ""} ${missing.join(", ")}`;
    } else if (schema.type === "array" && !Array.isArray(value)) return "expected a JSON array";
    return null;
}

function accumulateUsage(usage: RunUsage, type: string, data: any): boolean {
    if (type === "assistant.usage" && data) {
        usage.modelCalls += 1;
        usage.inputTokens += Number(data.inputTokens ?? 0);
        usage.outputTokens += Number(data.outputTokens ?? 0);
        usage.credits = Math.round((usage.credits + Number(data.cost ?? 0)) * 1000) / 1000;
    } else if (type === "tool.execution_start") {
        usage.toolCalls += 1;
    } else return false;
    return true;
}
