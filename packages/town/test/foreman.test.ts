import { describe, expect, it } from "vitest";
import { Director } from "../src/director/director.ts";
import type { WorldEvent } from "../src/events/schema.ts";
import { FOREMAN_SESSION, ForemanTranslator, type ForemanRun, type ForemanRunEvent } from "../src/foreman.ts";
import { initialState, reduce } from "../src/world/model.ts";

const ts = (s: number) => new Date(Date.UTC(2026, 11, 1, 9, 0, s)).toISOString();
const ev = (runId: string, seq: number, type: string, data: unknown): ForemanRunEvent => ({ runId, seq, ts: ts(seq), type, data });
const run = (status: ForemanRun["status"], extra: Partial<ForemanRun> = {}): ForemanRun => ({ id: "run_1", agentId: "agt_triage", agentName: "Bug triage", status, ...extra });

function setup() {
    const tr = new ForemanTranslator();
    const out: WorldEvent[] = [...tr.start(0)];
    tr.agents([{ id: "agt_triage", name: "Bug triage", description: "Triage incoming bugs" }]);
    return { tr, out };
}

describe("Foreman translator", () => {
    it("starts the session once, as Foreman", () => {
        const tr = new ForemanTranslator();
        expect(tr.start(0)).toEqual([{ t: 0, kind: "session.start", sessionId: FOREMAN_SESSION, name: "Foreman" }]);
        expect(tr.start(1)).toEqual([]);
    });

    it("raises a workshop when an agent's run starts and announces the ticket", () => {
        const { tr, out } = setup();
        tr.work([{ id: "wrk_1", state: "working", agentId: "agt_triage", ticket: { key: "PLAT-12", title: "Flow blocked" } }], 0);
        out.push(...tr.run(run("running", { source: { kind: "work", workItemId: "wrk_1" } }), 1));
        expect(out.slice(1)).toEqual([
            { t: 1, kind: "agent.spawn", agentId: "agt_triage", parentId: FOREMAN_SESSION, type: "Bug triage Triage incoming bugs", name: "Bug triage" },
            { t: 1, kind: "agent.task", agentId: "agt_triage", fromId: FOREMAN_SESSION, summary: "PLAT-12" },
            { t: 1, kind: "agent.status", agentId: "agt_triage", status: "working" },
        ]);
        // A second run of the same agent does not raise a second workshop.
        expect(tr.run({ ...run("running"), id: "run_2", prompt: "Summarise PLAT-13\nmore" }, 2).map((e) => e.kind)).toEqual(["agent.task", "agent.status"]);
    });

    it("translates tool calls, each once, and attributes sub-agent calls to the sub-agent", () => {
        const { tr } = setup();
        tr.run(run("running"), 0);
        const first = tr.events("run_1", [
            ev("run_1", 1, "assistant.turn_start", {}),
            ev("run_1", 2, "tool.execution_start", { toolCallId: "c1", toolName: "jira_get_issue", arguments: { key: "PLAT-12" } }),
            ev("run_1", 3, "tool.execution_complete", { toolCallId: "c1", toolName: "jira_get_issue", success: true }),
            ev("run_1", 4, "subagent.started", { toolCallId: "s1", agentName: "Log reader" }),
            ev("run_1", 5, "tool.execution_start", { toolCallId: "c2", toolName: "pp_env_list", arguments: {}, parentToolCallId: "s1" }),
        ]);
        expect(first.map((e) => e.kind)).toEqual(["agent.status", "tool.start", "tool.end", "agent.spawn", "agent.task", "tool.start"]);
        expect(first[1]).toMatchObject({ agentId: "agt_triage", callId: "run_1:c1", tool: "jira_get_issue", input: { key: "PLAT-12" } });
        expect(first[2]).toMatchObject({ ok: true, ms: 1000 });
        expect(first[3]).toMatchObject({ agentId: "run_1:s1", parentId: "agt_triage", name: "Log reader" });
        expect(first[5]).toMatchObject({ agentId: "run_1:s1", tool: "pp_env_list" });
        // The same page again (a refetch) adds nothing.
        expect(tr.events("run_1", [ev("run_1", 5, "tool.execution_start", { toolCallId: "c2", toolName: "pp_env_list" })])).toEqual([]);
        expect(tr.cursor("run_1")).toBe(5);
    });

    it("marks failed tool calls", () => {
        const { tr } = setup();
        tr.run(run("running"), 0);
        const out = tr.events("run_1", [
            ev("run_1", 1, "tool.execution_start", { toolCallId: "c1", toolName: "run_azure_cli" }),
            ev("run_1", 2, "tool.execution_complete", { toolCallId: "c1", success: false, error: { message: "refused" } }),
        ]);
        expect(out[1]).toMatchObject({ kind: "tool.end", ok: false });
    });

    it("puts the agent in waiting on approvals and questions", () => {
        const { tr } = setup();
        tr.run(run("running"), 0);
        const out = tr.events("run_1", [
            ev("run_1", 1, "foreman.approval_requested", { approvalId: "apr_1", toolName: "jira_transition" }),
            ev("run_1", 2, "foreman.approval_decided", { approvalId: "apr_1", allowed: false }),
            ev("run_1", 3, "foreman.question_asked", { approvalId: "apr_2", question: "Which env?" }),
            ev("run_1", 4, "foreman.question_answered", { approvalId: "apr_2", answered: true }),
        ]);
        expect(out.map((e) => (e.kind === "permission" ? `${e.tool}:${e.state}` : e.kind))).toEqual([
            "jira_transition:asked",
            "jira_transition:denied",
            "ask_for_info:asked",
            "ask_for_info:granted",
        ]);
        expect(tr.run(run("waiting_approval"), 5)).toEqual([{ t: 5, kind: "permission", agentId: "agt_triage", tool: "approval", state: "asked" }]);
    });

    it("finishes a run with a result, closing what the events left open", () => {
        const { tr } = setup();
        tr.run(run("running"), 0);
        tr.events("run_1", [ev("run_1", 1, "tool.execution_start", { toolCallId: "c1", toolName: "jira_search" }), ev("run_1", 2, "subagent.started", { toolCallId: "s1", agentName: "Helper" })]);
        const out = tr.run(run("failed"), 10_000);
        expect(out.map((e) => e.kind)).toEqual(["tool.end", "agent.done", "agent.result"]);
        expect(out[2]).toMatchObject({ agentId: "agt_triage", ok: false });
        expect(tr.following("run_1")).toBe(false);
        expect(tr.run(run("failed"), 11_000)).toEqual([]);
    });

    it("ignores runs that were already over when first seen", () => {
        const { tr } = setup();
        expect(tr.run(run("succeeded"), 0)).toEqual([]);
        expect(tr.events("run_1", [ev("run_1", 1, "tool.execution_start", { toolCallId: "c1", toolName: "jira_search" })])).toEqual([]);
    });

    it("joins a run already under way without replaying its past", () => {
        const { tr } = setup();
        const out = tr.joinRun(run("running"), 40, 0);
        expect(out.map((e) => e.kind)).toEqual(["agent.spawn", "agent.status"]);
        expect(tr.cursor("run_1")).toBe(40);
        expect(tr.events("run_1", [ev("run_1", 12, "tool.execution_start", { toolCallId: "old", toolName: "jira_search" })])).toEqual([]);
    });

    it("puts the work queue on the quest board, only when it changes", () => {
        const { tr } = setup();
        const items = [
            { id: "w1", state: "done", ticket: { key: "PLAT-1", title: "Old" } },
            { id: "w2", state: "working", ticket: { key: "PLAT-2" } },
            { id: "w3", state: "inbox", ticket: { key: "PLAT-3" } },
        ];
        const out = tr.work(items, 0);
        expect(out).toEqual([
            {
                t: 0,
                kind: "plan",
                items: [
                    { id: "w2", text: "PLAT-2", done: false },
                    { id: "w1", text: "PLAT-1 Old", done: true },
                ],
            },
        ]);
        expect(tr.work(items, 1)).toEqual([]);
    });

    it("drives the town end to end: errands to Jira and Power Platform, then a result", () => {
        const { tr, out } = setup();
        out.push(...tr.run(run("running"), 0));
        out.push(
            ...tr.events("run_1", [
                ev("run_1", 1, "tool.execution_start", { toolCallId: "c1", toolName: "jira_get_issue", arguments: { key: "PLAT-12" } }),
                ev("run_1", 2, "tool.execution_start", { toolCallId: "c2", toolName: "pp_env_list", arguments: {} }),
                ev("run_1", 3, "tool.execution_complete", { toolCallId: "c1", success: true }),
                ev("run_1", 4, "tool.execution_complete", { toolCallId: "c2", success: true }),
            ]),
        );
        out.push(...tr.run(run("succeeded"), 5000));
        const d = new Director();
        let s = initialState();
        for (const e of out) {
            s = reduce(s, e);
            d.onEvent(e);
        }
        expect(s.serviceOrder).toEqual(["jira", "power"]);
        expect(s.agents.agt_triage!.status).toBe("idle");
        expect(d.siteOf("jira")).toBeDefined();
        expect(d.siteOf("power")).toBeDefined();
        expect(d.workers.some((w) => w.kind === "foreman" && w.carry === "crate")).toBe(true);
    });
});
