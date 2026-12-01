import { describe, expect, it } from "vitest";
import type { WorldEvent } from "../src/events/schema.ts";
import { initialState, orchestratorOf, reduce, RECENT_LIMIT, type WorldState } from "../src/world/model.ts";
import { toolFamily } from "../src/world/tools.ts";

const run = (events: WorldEvent[], s: WorldState = initialState()) => events.reduce(reduce, s);
const start: WorldEvent = { t: 0, kind: "session.start", sessionId: "s1" };

describe("world model reducer", () => {
    it("creates the orchestrator on session start", () => {
        const s = run([start]);
        expect(orchestratorOf(s)?.isOrchestrator).toBe(true);
        expect(s.agentOrder).toEqual(["s1"]);
    });

    it("spawns agents parented to the orchestrator by default", () => {
        const s = run([start, { t: 1, kind: "agent.spawn", agentId: "a", type: "Explore", name: "Explorer" }]);
        expect(s.agents.a!.parentId).toBe("s1");
        expect(s.agents.a!.status).toBe("idle");
        expect(s.agentOrder).toEqual(["s1", "a"]);
    });

    it("tracks tool calls in flight and agent status", () => {
        let s = run([
            start,
            { t: 1, kind: "agent.spawn", agentId: "a", type: "Explore", name: "Explorer" },
            { t: 2, kind: "agent.task", agentId: "a", fromId: "s1", summary: "look around" },
            { t: 3, kind: "tool.start", agentId: "a", callId: "c1", tool: "Read" },
            { t: 3, kind: "tool.start", agentId: "a", callId: "c2", tool: "Grep" },
        ]);
        expect(s.agents.a!.status).toBe("working");
        expect(s.agents.a!.active).toBe(2);
        expect(s.active.c1!.family).toBe("read");

        s = run([{ t: 4, kind: "tool.end", agentId: "a", callId: "c1", ok: true, ms: 1 }], s);
        expect(s.agents.a!.status).toBe("working");
        s = run([{ t: 5, kind: "tool.end", agentId: "a", callId: "c2", ok: false, ms: 2 }], s);
        expect(s.agents.a!.status).toBe("thinking");
        expect(s.agents.a!.errors).toBe(1);
        expect(s.agents.a!.toolCalls).toBe(2);
        expect(Object.keys(s.active)).toHaveLength(0);
        expect(s.recent[0]).toMatchObject({ callId: "c2", ok: false });
    });

    it("ignores duplicate starts and unknown ends", () => {
        const s = run([
            start,
            { t: 1, kind: "tool.start", agentId: "s1", callId: "c1", tool: "Read" },
            { t: 1, kind: "tool.start", agentId: "s1", callId: "c1", tool: "Read" },
            { t: 2, kind: "tool.end", agentId: "s1", callId: "nope", ok: true, ms: 1 },
        ]);
        expect(s.agents.s1!.active).toBe(1);
        expect(s.agents.s1!.toolCalls).toBe(1);
    });

    it("creates agents it never saw spawn", () => {
        const s = run([start, { t: 1, kind: "tool.start", agentId: "ghost", callId: "c", tool: "Bash" }]);
        expect(s.agents.ghost).toMatchObject({ type: "unknown", parentId: "s1", status: "working" });
    });

    it("keeps finished agents finished", () => {
        const s = run([
            start,
            { t: 1, kind: "agent.spawn", agentId: "a", type: "Plan", name: "Planner" },
            { t: 2, kind: "agent.done", agentId: "a", ok: true },
            { t: 3, kind: "agent.status", agentId: "a", status: "thinking" },
            { t: 4, kind: "tool.start", agentId: "a", callId: "c", tool: "Read" },
        ]);
        expect(s.agents.a!.status).toBe("done");
        expect(s.agents.a!.endedAt).toBe(2);
    });

    it("returns a long-lived agent to idle after a result", () => {
        const s = run([
            start,
            { t: 1, kind: "agent.spawn", agentId: "a", type: "Plan", name: "Planner" },
            { t: 2, kind: "agent.task", agentId: "a", fromId: "s1", summary: "x" },
            { t: 3, kind: "agent.result", agentId: "a", ok: true },
        ]);
        expect(s.agents.a!.status).toBe("idle");
    });

    it("accumulates cost, replaces plan, handles context and compaction", () => {
        const s = run([
            start,
            { t: 1, kind: "cost", usd: 0.1 },
            { t: 2, kind: "cost", usd: 0.25 },
            { t: 3, kind: "plan", items: [{ id: "1", text: "x", done: false }] },
            { t: 4, kind: "context", agentId: "s1", used: 150000, max: 200000 },
            { t: 5, kind: "compact", agentId: "s1" },
        ]);
        expect(s.costUsd).toBeCloseTo(0.35);
        expect(s.plan).toHaveLength(1);
        expect(s.agents.s1!.context).toEqual({ used: 30000, max: 200000 });
    });

    it("marks agents waiting on permission", () => {
        let s = run([start, { t: 1, kind: "permission", agentId: "s1", tool: "Bash", state: "asked" }]);
        expect(s.agents.s1!.status).toBe("waiting");
        s = run([{ t: 2, kind: "permission", agentId: "s1", tool: "Bash", state: "granted" }], s);
        expect(s.agents.s1!.status).toBe("thinking");
    });

    it("caps the recent list", () => {
        const events: WorldEvent[] = [start];
        for (let i = 0; i < RECENT_LIMIT + 10; i++) {
            events.push({ t: i, kind: "tool.start", agentId: "s1", callId: `c${i}`, tool: "Read" });
            events.push({ t: i, kind: "tool.end", agentId: "s1", callId: `c${i}`, ok: true, ms: 1 });
        }
        expect(run(events).recent).toHaveLength(RECENT_LIMIT);
    });

    it("never mutates the previous state", () => {
        const s0 = run([start]);
        const snapshot = JSON.stringify(s0);
        run([{ t: 1, kind: "tool.start", agentId: "s1", callId: "c", tool: "Read" }], s0);
        expect(JSON.stringify(s0)).toBe(snapshot);
    });
});

describe("tool families", () => {
    it("classifies known tools, MCP, tests and unknowns", () => {
        expect(toolFamily("Read")).toBe("read");
        expect(toolFamily("Glob")).toBe("search");
        expect(toolFamily("MultiEdit")).toBe("edit");
        expect(toolFamily("Bash", { command: "ls -la" })).toBe("bash");
        expect(toolFamily("Bash", { command: "npm test -- auth" })).toBe("test");
        expect(toolFamily("Bash", { command: "npx vitest run" })).toBe("test");
        expect(toolFamily("mcp__github__get_issue")).toBe("mcp");
        expect(toolFamily("Task")).toBe("delegate");
        expect(toolFamily("BrandNewTool")).toBe("other");
    });
});
