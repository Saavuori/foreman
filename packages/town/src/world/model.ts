import type { AgentRunStatus, PlanItem, WorldEvent } from "../events/schema.ts";
import { classify } from "./services.ts";
import { toolFamily, type ToolFamily } from "./tools.ts";

/**
 * The world model: plain data and a pure reducer, no graphics.
 * `(state, event) → state`. Unit-testable and replayable.
 */

export type AgentStatus = AgentRunStatus | "done" | "failed";

export interface Agent {
    id: string;
    parentId?: string;
    type: string;
    name: string;
    isOrchestrator: boolean;
    status: AgentStatus;
    task?: string;
    spawnedAt: number;
    endedAt?: number;
    context?: { used: number; max: number };
    toolCalls: number;
    errors: number;
    /** Number of tool calls currently in flight. */
    active: number;
}

export interface ActiveCall {
    callId: string;
    agentId: string;
    tool: string;
    family: ToolFamily;
    service: string;
    action: string;
    detail?: string;
    startedAt: number;
}

/** How a service (Jira, Teams, Files…) has been used this session. */
export interface ServiceUse {
    id: string;
    name: string;
    color: number;
    calls: number;
    errors: number;
    active: number;
    firstAt: number;
    lastAt: number;
    lastAction: string;
    lastDetail?: string;
    lastAgentId: string;
    lastOk?: boolean;
}

export interface FinishedCall {
    callId: string;
    agentId: string;
    tool: string;
    ok: boolean;
    ms: number;
}

export interface WorldState {
    t: number;
    sessionId?: string;
    sessionName?: string;
    agents: Readonly<Record<string, Agent>>;
    /** Agent ids in spawn order. */
    agentOrder: readonly string[];
    active: Readonly<Record<string, ActiveCall>>;
    /** Most recent finished tool calls, newest first. */
    recent: readonly FinishedCall[];
    plan: readonly PlanItem[];
    costUsd: number;
    eventCount: number;
    services: Readonly<Record<string, ServiceUse>>;
    /** Service ids in first-use order. */
    serviceOrder: readonly string[];
}

export const RECENT_LIMIT = 30;

export function initialState(): WorldState {
    return { t: 0, agents: {}, agentOrder: [], active: {}, recent: [], plan: [], costUsd: 0, eventCount: 0, services: {}, serviceOrder: [] };
}

/** The orchestrator agent id for a session. Tool calls with this agentId originate at Town Hall. */
export function orchestratorOf(state: WorldState): Agent | undefined {
    return state.sessionId ? state.agents[state.sessionId] : undefined;
}

export function isFinished(a: Agent): boolean {
    return a.status === "done" || a.status === "failed";
}

export function reduce(state: WorldState, e: WorldEvent): WorldState {
    const s: WorldState = { ...state, t: Math.max(state.t, e.t), eventCount: state.eventCount + 1 };

    switch (e.kind) {
        case "session.start": {
            const orchestrator: Agent = {
                id: e.sessionId,
                type: "orchestrator",
                name: "Orchestrator",
                isOrchestrator: true,
                status: "thinking",
                spawnedAt: e.t,
                toolCalls: 0,
                errors: 0,
                active: 0,
            };
            return {
                ...s,
                sessionId: e.sessionId,
                sessionName: e.name,
                agents: { ...s.agents, [e.sessionId]: orchestrator },
                agentOrder: s.agentOrder.includes(e.sessionId) ? s.agentOrder : [...s.agentOrder, e.sessionId],
            };
        }

        case "agent.spawn": {
            const existing = s.agents[e.agentId];
            if (existing) {
                return withAgent(s, { ...existing, type: e.type, name: e.name, parentId: e.parentId ?? existing.parentId });
            }
            return addAgent(s, {
                id: e.agentId,
                parentId: e.parentId ?? s.sessionId,
                type: e.type,
                name: e.name,
                isOrchestrator: false,
                status: "idle",
                spawnedAt: e.t,
                toolCalls: 0,
                errors: 0,
                active: 0,
            });
        }

        case "agent.task": {
            const a = ensureAgent(s, e.agentId, e.t);
            return withAgent(a.state, { ...a.agent, task: e.summary, status: isFinished(a.agent) ? a.agent.status : "thinking" });
        }

        case "agent.status": {
            const a = ensureAgent(s, e.agentId, e.t);
            if (isFinished(a.agent)) return a.state;
            return withAgent(a.state, { ...a.agent, status: e.status });
        }

        case "agent.result": {
            const a = ensureAgent(s, e.agentId, e.t);
            if (isFinished(a.agent)) return a.state;
            return withAgent(a.state, { ...a.agent, status: a.agent.active > 0 ? "working" : "idle", errors: a.agent.errors });
        }

        case "agent.done": {
            const a = ensureAgent(s, e.agentId, e.t);
            return withAgent(a.state, { ...a.agent, status: e.ok ? "done" : "failed", endedAt: e.t });
        }

        case "tool.start": {
            if (s.active[e.callId]) return s;
            const a = ensureAgent(s, e.agentId, e.t);
            const info = classify(e.tool, e.input);
            const call: ActiveCall = {
                callId: e.callId,
                agentId: e.agentId,
                tool: e.tool,
                family: toolFamily(e.tool, e.input),
                service: info.service.id,
                action: info.action,
                detail: info.detail,
                startedAt: e.t,
            };
            const prevUse = a.state.services[info.service.id];
            const use: ServiceUse = {
                id: info.service.id,
                name: info.service.name,
                color: info.service.color,
                calls: (prevUse?.calls ?? 0) + 1,
                errors: prevUse?.errors ?? 0,
                active: (prevUse?.active ?? 0) + 1,
                firstAt: prevUse?.firstAt ?? e.t,
                lastAt: e.t,
                lastAction: info.action,
                lastDetail: info.detail,
                lastAgentId: e.agentId,
                lastOk: undefined,
            };
            const services = { ...a.state.services, [use.id]: use };
            const serviceOrder = prevUse ? a.state.serviceOrder : [...a.state.serviceOrder, use.id];
            const agent: Agent = {
                ...a.agent,
                toolCalls: a.agent.toolCalls + 1,
                active: a.agent.active + 1,
                status: isFinished(a.agent) ? a.agent.status : "working",
            };
            return { ...withAgent(a.state, agent), active: { ...a.state.active, [e.callId]: call }, services, serviceOrder };
        }

        case "tool.end": {
            const call = s.active[e.callId];
            if (!call) return s;
            const { [e.callId]: _ended, ...active } = s.active;
            const used = s.services[call.service];
            const services = used
                ? {
                      ...s.services,
                      [call.service]: {
                          ...used,
                          active: Math.max(0, used.active - 1),
                          errors: used.errors + (e.ok ? 0 : 1),
                          lastOk: used.lastAction === call.action ? e.ok : used.lastOk,
                      },
                  }
                : s.services;
            const prev = s.agents[call.agentId];
            const recent = [{ callId: e.callId, agentId: call.agentId, tool: call.tool, ok: e.ok, ms: e.ms }, ...s.recent].slice(0, RECENT_LIMIT);
            if (!prev) return { ...s, active, recent, services };
            const remaining = Math.max(0, prev.active - 1);
            const agent: Agent = {
                ...prev,
                active: remaining,
                errors: prev.errors + (e.ok ? 0 : 1),
                status: prev.status === "working" && remaining === 0 ? "thinking" : prev.status,
            };
            return { ...withAgent(s, agent), active, recent, services };
        }

        case "context": {
            const a = ensureAgent(s, e.agentId, e.t);
            return withAgent(a.state, { ...a.agent, context: { used: e.used, max: e.max } });
        }

        case "compact": {
            const a = ensureAgent(s, e.agentId, e.t);
            const ctx = a.agent.context;
            return withAgent(a.state, { ...a.agent, context: ctx ? { ...ctx, used: Math.round(ctx.max * 0.15) } : ctx });
        }

        case "cost":
            return { ...s, costUsd: s.costUsd + e.usd };

        case "plan":
            return { ...s, plan: e.items.map((i) => ({ ...i })) };

        case "permission": {
            const a = ensureAgent(s, e.agentId, e.t);
            if (isFinished(a.agent)) return a.state;
            if (e.state === "asked") return withAgent(a.state, { ...a.agent, status: "waiting" });
            return withAgent(a.state, { ...a.agent, status: a.agent.active > 0 ? "working" : "thinking" });
        }

        case "git":
            return s;
    }
}

function withAgent(s: WorldState, agent: Agent): WorldState {
    return { ...s, agents: { ...s.agents, [agent.id]: agent } };
}

function addAgent(s: WorldState, agent: Agent): WorldState {
    return { ...withAgent(s, agent), agentOrder: [...s.agentOrder, agent.id] };
}

/** Events may reference agents we never saw spawn (e.g. a relay attached mid-session). Create them on demand. */
function ensureAgent(s: WorldState, id: string, t: number): { state: WorldState; agent: Agent } {
    const existing = s.agents[id];
    if (existing) return { state: s, agent: existing };
    const agent: Agent = {
        id,
        parentId: s.sessionId,
        type: "unknown",
        name: id,
        isOrchestrator: false,
        status: "idle",
        spawnedAt: t,
        toolCalls: 0,
        errors: 0,
        active: 0,
    };
    return { state: addAgent(s, agent), agent };
}
