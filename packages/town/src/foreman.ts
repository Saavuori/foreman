import type { PlanItem, WorldEvent } from "./events/schema.ts";

/**
 * Turns Foreman's runs, run events and work items into town events.
 *
 * Pure and stateful: feed it what the capabilities return (`agents.list`, `runs.list`, `runs.events`,
 * `work.list`) and it returns the town events to push, each exactly once. It never fetches anything
 * itself; the web app does that through `rpc`, like every other page.
 *
 * Mapping:
 * - Foreman itself is the orchestrator (Town Hall). Work it hands out arrives as a messenger.
 * - A Foreman agent is a workshop. It is raised when the agent first starts a run in view and stays;
 *   a finished run is an `agent.result` (crate and confetti, or smoke), not the end of the agent.
 * - A sub-agent inside a run is a short-lived workshop of its own (`agent.spawn` … `agent.done`).
 * - Tool calls are errands; approvals and questions put the agent in "waiting on a person".
 * - The work queue's active tickets are the notes on the quest board.
 */

export const FOREMAN_SESSION = "foreman";

export interface ForemanAgent {
    id: string;
    name: string;
    description?: string;
}

export type ForemanRunStatus = "queued" | "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled";

export interface ForemanRun {
    id: string;
    agentId: string;
    agentName?: string;
    status: ForemanRunStatus;
    prompt?: string;
    source?: { kind?: string; workItemId?: string };
    createdAt?: string;
}

export interface ForemanRunEvent {
    runId: string;
    seq: number;
    ts: string;
    type: string;
    data: unknown;
}

export interface ForemanWorkItem {
    id: string;
    state: string;
    agentId?: string | null;
    ticket: { key: string; title?: string };
}

const TERMINAL: ForemanRunStatus[] = ["succeeded", "failed", "cancelled"];
/** Tickets shown on the quest board: the ones in hand, then the most recently finished. */
const BOARD_STATES = ["working", "needs_you", "review", "queued", "done", "failed"];
const BOARD_SIZE = 8;

interface RunTrack {
    agentId: string;
    status: ForemanRunStatus;
    /** Highest event sequence number already translated. */
    seq: number;
    /** Tool calls started but not finished: call id → start time. */
    open: Map<string, number>;
    /** Sub-agent tool call id → its town agent id, so its own tool calls are drawn as its errands. */
    subagents: Map<string, string>;
    /** Approval id → the tool it was for; the decision event carries only the id. */
    approvals: Map<string, string>;
}

export class ForemanTranslator {
    private started = false;
    private agentInfo = new Map<string, ForemanAgent>();
    private spawned = new Set<string>();
    private runs = new Map<string, RunTrack>();
    private ticketKeys = new Map<string, string>();
    private planKey = "";

    constructor(private readonly sessionId = FOREMAN_SESSION) {}

    /** The orchestrator. Returns the session start once; nothing after. */
    start(t = Date.now()): WorldEvent[] {
        if (this.started) return [];
        this.started = true;
        return [{ t, kind: "session.start", sessionId: this.sessionId, name: "Foreman" }];
    }

    /** Remember agent names and descriptions; workshops are raised only when an agent gets work. */
    agents(list: readonly ForemanAgent[]): WorldEvent[] {
        for (const a of list) this.agentInfo.set(a.id, a);
        return [];
    }

    /** Ticket keys by work item, so a run started from the queue is announced by its ticket. */
    work(items: readonly ForemanWorkItem[], t = Date.now()): WorldEvent[] {
        for (const i of items) this.ticketKeys.set(i.id, i.ticket.key);
        const shown = items
            .filter((i) => BOARD_STATES.includes(i.state))
            .sort((a, b) => BOARD_STATES.indexOf(a.state) - BOARD_STATES.indexOf(b.state))
            .slice(0, BOARD_SIZE);
        const plan: PlanItem[] = shown.map((i) => ({ id: i.id, text: i.ticket.title ? `${i.ticket.key} ${i.ticket.title}` : i.ticket.key, done: i.state === "done" }));
        const key = plan.map((p) => `${p.id}:${p.done}`).join("|");
        if (key === this.planKey) return [];
        this.planKey = key;
        return [{ t, kind: "plan", items: plan }];
    }

    /** Is this run still being followed (so its events should be fetched)? */
    following(runId: string): boolean {
        const r = this.runs.get(runId);
        return !!r && !TERMINAL.includes(r.status);
    }

    /** Last event sequence number already translated for a run (fetch events after it). */
    cursor(runId: string): number {
        return this.runs.get(runId)?.seq ?? 0;
    }

    /**
     * Start following a run that was already under way when the town opened, from `seq` on, without
     * replaying its past: its agent simply appears at work.
     */
    joinRun(run: ForemanRun, seq: number, t = Date.now()): WorldEvent[] {
        if (this.runs.has(run.id) || TERMINAL.includes(run.status)) return [];
        const out = this.ensureAgent(run, t);
        this.runs.set(run.id, { agentId: run.agentId, status: run.status, seq, open: new Map(), subagents: new Map(), approvals: new Map() });
        out.push(this.statusOf(run, t));
        return out;
    }

    /**
     * A run's status as `runs.list` reports it. New runs are announced (a messenger brings the ticket);
     * runs that reach the end report their result. Pass the run's remaining events to `events` first.
     */
    run(run: ForemanRun, t = Date.now()): WorldEvent[] {
        const known = this.runs.get(run.id);
        if (!known) {
            // A run that finished before we ever saw it running is history, not something to animate.
            if (TERMINAL.includes(run.status)) return [];
            const out = this.ensureAgent(run, t);
            this.runs.set(run.id, { agentId: run.agentId, status: run.status, seq: 0, open: new Map(), subagents: new Map(), approvals: new Map() });
            out.push({ t, kind: "agent.task", agentId: run.agentId, fromId: this.sessionId, summary: this.summaryOf(run) });
            if (run.status !== "queued") out.push(this.statusOf(run, t));
            return out;
        }
        if (known.status === run.status || TERMINAL.includes(known.status)) return [];
        known.status = run.status;
        if (!TERMINAL.includes(run.status)) return [this.statusOf(run, t)];
        // Finished: close any tool calls the events never closed, retire sub-agents, then the result.
        const out: WorldEvent[] = [];
        for (const [callId, start] of known.open) out.push({ t, kind: "tool.end", agentId: known.agentId, callId, ok: run.status === "succeeded", ms: Math.max(0, t - start) });
        known.open.clear();
        for (const sub of known.subagents.values()) out.push({ t, kind: "agent.done", agentId: sub, ok: run.status === "succeeded" });
        known.subagents.clear();
        out.push({ t, kind: "agent.result", agentId: known.agentId, ok: run.status === "succeeded" });
        return out;
    }

    /** Translate a page of a run's raw events (from `runs.events`). Events already seen are skipped. */
    events(runId: string, events: readonly ForemanRunEvent[]): WorldEvent[] {
        const r = this.runs.get(runId);
        if (!r) return [];
        const out: WorldEvent[] = [];
        for (const e of events) {
            if (e.seq <= r.seq) continue;
            r.seq = e.seq;
            out.push(...this.translate(runId, r, e));
        }
        return out;
    }

    // ---------------------------------------------------------------------------

    private translate(runId: string, r: RunTrack, e: ForemanRunEvent): WorldEvent[] {
        const t = Date.parse(e.ts) || Date.now();
        const d = (e.data ?? {}) as Record<string, unknown>;
        const str = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : undefined);
        // Inside a sub-agent, its tool calls belong to it.
        const actor = (parent?: string) => (parent && r.subagents.get(parent)) || r.agentId;

        switch (e.type) {
            case "tool.execution_start": {
                const toolCallId = str("toolCallId");
                const toolName = str("toolName");
                if (!toolCallId || !toolName) return [];
                const callId = `${runId}:${toolCallId}`;
                r.open.set(callId, t);
                return [{ t, kind: "tool.start", agentId: actor(str("parentToolCallId")), callId, tool: toolName, input: d.arguments }];
            }
            case "tool.execution_complete": {
                const toolCallId = str("toolCallId");
                if (!toolCallId) return [];
                const callId = `${runId}:${toolCallId}`;
                const start = r.open.get(callId);
                if (start === undefined) return [];
                r.open.delete(callId);
                return [{ t, kind: "tool.end", agentId: actor(str("parentToolCallId")), callId, ok: d.success !== false, ms: Math.max(0, t - start) }];
            }
            case "subagent.started": {
                const toolCallId = str("toolCallId");
                if (!toolCallId) return [];
                const id = `${runId}:${toolCallId}`;
                r.subagents.set(toolCallId, id);
                const name = str("agentName") ?? "Helper";
                return [
                    { t, kind: "agent.spawn", agentId: id, parentId: r.agentId, type: "subagent", name },
                    { t, kind: "agent.task", agentId: id, fromId: r.agentId, summary: name },
                ];
            }
            case "subagent.completed": {
                const toolCallId = str("toolCallId");
                const id = toolCallId ? r.subagents.get(toolCallId) : undefined;
                if (!toolCallId || !id) return [];
                r.subagents.delete(toolCallId);
                return [{ t, kind: "agent.done", agentId: id, ok: true, summary: str("summary") }];
            }
            case "foreman.approval_requested": {
                const tool = str("toolName") ?? "approval";
                const approvalId = str("approvalId");
                if (approvalId) r.approvals.set(approvalId, tool);
                return [{ t, kind: "permission", agentId: r.agentId, tool, state: "asked" }];
            }
            case "foreman.approval_decided": {
                const approvalId = str("approvalId");
                const tool = (approvalId && r.approvals.get(approvalId)) || "approval";
                if (approvalId) r.approvals.delete(approvalId);
                return [{ t, kind: "permission", agentId: r.agentId, tool, state: d.allowed === false ? "denied" : "granted" }];
            }
            case "foreman.question_asked":
                return [{ t, kind: "permission", agentId: r.agentId, tool: "ask_for_info", state: "asked" }];
            case "foreman.question_answered":
                return [{ t, kind: "permission", agentId: r.agentId, tool: "ask_for_info", state: d.answered === false ? "denied" : "granted" }];
            case "assistant.turn_start":
                return [{ t, kind: "agent.status", agentId: r.agentId, status: "thinking" }];
            default:
                return [];
        }
    }

    private ensureAgent(run: ForemanRun, t: number): WorldEvent[] {
        if (this.spawned.has(run.agentId)) return [];
        this.spawned.add(run.agentId);
        const info = this.agentInfo.get(run.agentId);
        const name = info?.name ?? run.agentName ?? run.agentId;
        // The workshop style comes from what the agent is for; its name and description say that.
        const type = `${name} ${info?.description ?? ""}`.trim();
        return [{ t, kind: "agent.spawn", agentId: run.agentId, parentId: this.sessionId, type, name }];
    }

    private statusOf(run: ForemanRun, t: number): WorldEvent {
        if (run.status === "waiting_approval") return { t, kind: "permission", agentId: run.agentId, tool: "approval", state: "asked" };
        return { t, kind: "agent.status", agentId: run.agentId, status: run.status === "queued" ? "idle" : "working" };
    }

    private summaryOf(run: ForemanRun): string {
        const key = run.source?.workItemId ? this.ticketKeys.get(run.source.workItemId) : undefined;
        if (key) return key;
        const first = (run.prompt ?? "").split("\n").find((l) => l.trim()) ?? "";
        return first.length > 60 ? `${first.slice(0, 59)}…` : first || (run.agentName ?? "New task");
    }
}
