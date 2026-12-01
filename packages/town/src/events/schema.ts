/**
 * The normalized event stream. Every adapter (simulator, replay, Claude Code hooks, Agent SDK…)
 * translates its source into these events; nothing downstream knows where they came from.
 *
 * `t` is milliseconds on the source's clock. Events are expected in non-decreasing `t` order.
 */
export type AgentRunStatus = "thinking" | "working" | "waiting" | "idle";

export interface PlanItem {
    id: string;
    text: string;
    done: boolean;
}

export type WorldEvent =
    | { t: number; kind: "session.start"; sessionId: string; name?: string }
    | { t: number; kind: "agent.spawn"; agentId: string; parentId?: string; type: string; name: string }
    | { t: number; kind: "agent.task"; agentId: string; fromId: string; summary: string }
    | { t: number; kind: "agent.status"; agentId: string; status: AgentRunStatus }
    | { t: number; kind: "agent.done"; agentId: string; ok: boolean; summary?: string }
    /** A long-lived agent finished one piece of work (a run) and stays in town, idle until the next. */
    | { t: number; kind: "agent.result"; agentId: string; ok: boolean; summary?: string }
    | { t: number; kind: "tool.start"; agentId: string; callId: string; tool: string; input?: unknown }
    | { t: number; kind: "tool.end"; agentId: string; callId: string; ok: boolean; ms: number }
    | { t: number; kind: "context"; agentId: string; used: number; max: number }
    | { t: number; kind: "compact"; agentId: string }
    /** Incremental cost in USD since the previous `cost` event. */
    | { t: number; kind: "cost"; usd: number }
    | { t: number; kind: "permission"; agentId: string; tool: string; state: "asked" | "granted" | "denied" }
    | { t: number; kind: "plan"; items: PlanItem[] }
    | { t: number; kind: "git"; action: "commit" | "push" | "pr"; label: string };

export type EventKind = WorldEvent["kind"];
export type EventOf<K extends EventKind> = Extract<WorldEvent, { kind: K }>;
