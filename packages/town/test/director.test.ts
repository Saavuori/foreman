import { describe, expect, it } from "vitest";
import { Director } from "../src/director/director.ts";
import type { WorldEvent } from "../src/events/schema.ts";

const S = "s1";

function setup(opts = {}) {
    const d = new Director(undefined, { walkSpeed: 10, minWork: 0.5, batchWindow: 1, maxPerAgent: 2, ...opts });
    d.onEvent({ t: 0, kind: "session.start", sessionId: S });
    d.onEvent({ t: 0, kind: "agent.spawn", agentId: "a", type: "Explore", name: "Explorer" });
    d.drainFx();
    return d;
}

const start = (callId: string, tool = "Read", agentId = "a"): WorldEvent => ({ t: 0, kind: "tool.start", agentId, callId, tool });
const end = (callId: string, ok = true, agentId = "a"): WorldEvent => ({ t: 0, kind: "tool.end", agentId, callId, ok, ms: 5 });

function runFor(d: Director, seconds: number, dt = 1 / 30) {
    for (let t = 0; t < seconds; t += dt) d.tick(dt);
}

describe("director", () => {
    it("raises a workshop when an agent spawns", () => {
        const d = new Director();
        d.onEvent({ t: 0, kind: "session.start", sessionId: S });
        d.onEvent({ t: 0, kind: "agent.spawn", agentId: "a", type: "Explore", name: "Explorer" });
        expect(d.lotOf("a")).toBeDefined();
        expect(d.drainFx()).toEqual([expect.objectContaining({ kind: "rise", agentId: "a" })]);
        expect(d.lotOf(S)).toBeUndefined();
    });

    it("sends a worker on an errand and brings it back with a trophy", () => {
        const d = setup();
        d.onEvent(start("c1"));
        expect(d.workers).toHaveLength(1);
        const w = d.workers[0]!;
        expect(w).toMatchObject({ kind: "errand", service: "files", mode: "fetch", dest: "site", phase: "outbound", carry: "none" });

        runFor(d, w.pathLen / 10 + 0.1);
        expect(w.phase).toBe("working");

        // Still working: the call hasn't ended yet, however long it takes.
        runFor(d, 3);
        expect(w.phase).toBe("working");

        d.onEvent(end("c1"));
        d.tick(0.05);
        expect(w.phase).toBe("returning");
        expect(w.carry).toBe("book");

        runFor(d, w.pathLen / 10 + 0.2);
        expect(d.workers).toHaveLength(0);
    });

    it("gives quick calls a minimum time on screen", () => {
        const d = setup({ minWork: 2 });
        d.onEvent(start("c1"));
        d.onEvent(end("c1"));
        const w = d.workers[0]!;
        runFor(d, w.pathLen / 10 + 1);
        expect(w.phase).toBe("working");
        runFor(d, 1.2);
        expect(w.phase).toBe("returning");
    });

    it("batches a burst of the same errand into one worker", () => {
        const d = setup();
        for (let i = 0; i < 10; i++) d.onEvent(start(`c${i}`));
        expect(d.workers).toHaveLength(1);
        expect(d.workers[0]!.count).toBe(10);
    });

    it("does not batch across families or agents", () => {
        const d = setup();
        d.onEvent({ t: 0, kind: "agent.spawn", agentId: "b", type: "Plan", name: "Planner" });
        d.onEvent(start("c1", "Read"));
        d.onEvent(start("c2", "Grep"));
        d.onEvent(start("c3", "Read", "b"));
        expect(d.workers.map((w) => [w.agentId, w.service])).toEqual([
            ["a", "files"],
            ["a", "search"],
            ["b", "files"],
        ]);
    });

    it("queues beyond the per-agent cap and catches up", () => {
        const d = setup({ maxPerAgent: 2 });
        d.onEvent(start("c1", "Read"));
        d.onEvent(start("c2", "Grep"));
        d.onEvent(start("c3", "Bash"));
        d.onEvent(start("c4", "WebFetch"));
        expect(d.workers).toHaveLength(2);
        expect(d.queued).toBe(2);
        expect(d.catchUp).toBeGreaterThan(1);
        for (const id of ["c1", "c2", "c3", "c4"]) d.onEvent(end(id));
        runFor(d, 20);
        expect(d.queued).toBe(0);
        expect(d.workers).toHaveLength(0);
    });

    it("marks failed errands and puffs smoke", () => {
        const d = setup();
        d.onEvent(start("c1", "Bash"));
        d.onEvent(end("c1", false));
        runFor(d, 5);
        expect(d.drainFx().some((f) => f.kind === "smoke")).toBe(true);
    });

    it("sends Edit workers to their own scaffold and ignores delegation calls", () => {
        const d = setup();
        d.onEvent(start("c1", "Edit"));
        d.onEvent(start("c2", "Task"));
        expect(d.workers).toHaveLength(1);
        expect(d.workers[0]).toMatchObject({ dest: "scaffold", carry: "plank" });
    });

    it("sends a messenger with the task and a foreman with the result", () => {
        const d = setup();
        d.onEvent({ t: 0, kind: "agent.task", agentId: "a", fromId: S, summary: "go" });
        expect(d.workers[0]).toMatchObject({ kind: "messenger", carry: "scroll", agentId: S });
        d.onEvent({ t: 1, kind: "agent.done", agentId: "a", ok: true });
        expect(d.workers[1]).toMatchObject({ kind: "foreman", carry: "crate", agentId: "a" });
        expect(d.drainFx().map((f) => f.kind)).toContain("confetti");
        runFor(d, 10);
        expect(d.workers).toHaveLength(0);
    });

    it("starts orchestrator errands at Town Hall", () => {
        const d = setup();
        d.onEvent(start("c1", "Read", S));
        const w = d.workers[0]!;
        expect(Math.hypot(w.x, w.z)).toBeLessThan(4);
    });

    it("packs up a finished workshop after a while", () => {
        const d = setup({ packAfter: 5 });
        d.onEvent({ t: 1, kind: "agent.done", agentId: "a", ok: true });
        runFor(d, 3);
        expect(d.lotOf("a")).toBeDefined();
        runFor(d, 10);
        expect(d.lotOf("a")).toBeUndefined();
        expect(d.drainFx().map((f) => f.kind)).toContain("pack");
    });

    it("raises a service site on first use, once", () => {
        const d = setup();
        d.onEvent({ t: 0, kind: "tool.start", agentId: "a", callId: "j1", tool: "mcp__atlassian__getJiraIssue", input: { issueKey: "HR-1" } });
        d.onEvent({ t: 0, kind: "tool.start", agentId: "a", callId: "t1", tool: "mcp__teams__send_channel_message", input: { channel: "Ops" } });
        d.onEvent({ t: 0, kind: "tool.start", agentId: S, callId: "j2", tool: "mcp__atlassian__addCommentToJiraIssue" });
        const sites = d
            .drainFx()
            .filter((f) => f.kind === "site")
            .map((f) => f.serviceId);
        expect(sites).toEqual(["jira", "teams"]);
        expect(d.siteOf("jira")!.slot).toBe(0);
        expect(d.siteOf("teams")!.slot).toBe(1);
    });

    it("fetches come back loaded, deliveries go out loaded", () => {
        const d = setup();
        d.onEvent({ t: 0, kind: "tool.start", agentId: "a", callId: "j1", tool: "mcp__atlassian__getJiraIssue", input: { issueKey: "HR-1" } });
        d.onEvent({ t: 0, kind: "tool.start", agentId: "a", callId: "t1", tool: "mcp__teams__send_channel_message", input: { channel: "Ops" } });
        const fetcher = d.workers[0]!;
        const sender = d.workers[1]!;
        expect(fetcher).toMatchObject({ mode: "fetch", carry: "none", action: "get issue", detail: "HR-1" });
        expect(sender).toMatchObject({ mode: "deliver", carry: "letter", detail: "Ops" });
        d.onEvent(end("j1"));
        d.onEvent(end("t1"));
        for (let i = 0; i < 600 && (fetcher.phase !== "returning" || sender.phase !== "returning"); i++) d.tick(1 / 60);
        expect(fetcher).toMatchObject({ phase: "returning", carry: "ticket" });
        expect(sender).toMatchObject({ phase: "returning", carry: "none" });
        expect(d.drainFx().some((f) => f.kind === "plane" && f.serviceId === "teams")).toBe(true);
    });

    it("does not batch different actions on the same service", () => {
        const d = setup();
        d.onEvent({ t: 0, kind: "tool.start", agentId: "a", callId: "j1", tool: "mcp__atlassian__getJiraIssue" });
        d.onEvent({ t: 0, kind: "tool.start", agentId: "a", callId: "j2", tool: "mcp__atlassian__addCommentToJiraIssue" });
        expect(d.workers).toHaveLength(2);
    });

    it("keeps a long-lived agent after a result, packs it when idle and raises it again for new work", () => {
        const d = setup({ packAfter: 5 });
        d.onEvent({ t: 1, kind: "agent.result", agentId: "a", ok: true });
        expect(d.drainFx().map((f) => f.kind)).toContain("confetti");
        expect(d.workers.some((w) => w.kind === "foreman" && w.carry === "crate")).toBe(true);
        runFor(d, 12);
        expect(d.lotOf("a")).toBeUndefined();
        d.drainFx();
        d.onEvent({ t: 2, kind: "agent.task", agentId: "a", fromId: S, summary: "PLAT-7" });
        expect(d.lotOf("a")).toBeDefined();
        expect(d.drainFx().map((f) => f.kind)).toContain("rise");
    });

    it("does not pack up an agent that got new work after its result", () => {
        const d = setup({ packAfter: 5 });
        d.onEvent({ t: 1, kind: "agent.result", agentId: "a", ok: true });
        runFor(d, 3);
        d.onEvent({ t: 2, kind: "agent.task", agentId: "a", fromId: S, summary: "PLAT-8" });
        runFor(d, 12);
        expect(d.lotOf("a")).toBeDefined();
    });

    it("pauses at speed 0", () => {
        const d = setup();
        d.onEvent(start("c1"));
        d.speed = 0;
        const { x, z } = d.workers[0]!;
        runFor(d, 2);
        expect(d.workers[0]).toMatchObject({ x, z });
    });
});
