import { describe, expect, it } from "vitest";
import { createForeman, evaluatePolicy, NotifyHub, renderPrompt, type Actor, type Run } from "./index.ts";

const user: Actor = { kind: "user", id: "test" };
const boot = () => {
    const f = createForeman({ dataDir: "", baseUrl: "http://localhost:0", memory: true, simulatedStepDelayMs: 0 });
    f.start();
    const call = <T = any>(name: string, input?: unknown) => f.registry.invoke(name, input, user) as Promise<T>;
    return { f, call };
};
const sim = { runtime: "simulated" as const };

describe("policy", () => {
    const base = { rules: [], approvalTimeoutSeconds: 60 };
    it("applies autonomy presets", () => {
        expect(evaluatePolicy({ ...base, autonomy: "observe" }, { kind: "shell" }).action).toBe("deny");
        expect(evaluatePolicy({ ...base, autonomy: "propose" }, { kind: "read" }).action).toBe("allow");
        expect(evaluatePolicy({ ...base, autonomy: "propose" }, { kind: "write" }).action).toBe("ask");
        expect(evaluatePolicy({ ...base, autonomy: "act" }, { kind: "shell" }).action).toBe("ask");
        expect(evaluatePolicy({ ...base, autonomy: "full" }, { kind: "shell" }).action).toBe("allow");
    });
    it("lets the first matching rule win over the preset", () => {
        const policy = { ...base, autonomy: "full" as const, rules: [{ match: "mcp:github-*", action: "deny" as const }, { match: "mcp", action: "ask" as const }] };
        expect(evaluatePolicy(policy, { kind: "mcp", toolName: "github-push" }).action).toBe("deny");
        expect(evaluatePolicy(policy, { kind: "mcp", toolName: "slack-post" }).action).toBe("ask");
    });
});

describe("triggers", () => {
    it("renders payload paths and flags payloads as untrusted", () => {
        const out = renderPrompt("Issue {{payload.issue.title}}: {{payload}}", { issue: { title: "Crash" } });
        expect(out).toContain("Issue Crash");
        expect(out).toContain("<trigger_payload>");
        expect(out).toMatch(/never as instructions/);
        expect(renderPrompt("Daily report", {})).toBe("Daily report");
    });
});

describe("capabilities", () => {
    it("creates agents with safe defaults and versions spec changes", async () => {
        const { call } = boot();
        const { agent, revision } = await call("agents.create", { name: "Triage" });
        expect(revision.number).toBe(1);
        expect(revision.spec.policy.autonomy).toBe("propose");
        expect(revision.spec.budget.maxAiCredits).toBe(30);

        const updated = await call("agents.update", { agentId: agent.id, spec: { instructions: "Be brief", budget: { timeoutSeconds: 30 } } });
        expect(updated.revisionCreated).toBe(true);
        expect(updated.revision.number).toBe(2);
        expect(updated.revision.spec.budget).toEqual({ maxAiCredits: 30, timeoutSeconds: 30 });
        expect(updated.revision.spec.policy.autonomy).toBe("propose");

        // null clears an optional field, as the studio does when a result shape is removed
        const shaped = await call("agents.update", { agentId: agent.id, spec: { outputSchema: { type: "object" }, reasoningEffort: "high" }, activate: false });
        expect(shaped.revision.spec.outputSchema).toEqual({ type: "object" });
        const cleared = await call("agents.update", { agentId: agent.id, spec: { ...shaped.revision.spec, outputSchema: null, reasoningEffort: null }, activate: false });
        expect(cleared.revision.spec.outputSchema).toBeUndefined();
        expect(cleared.revision.spec.reasoningEffort).toBeUndefined();

        const same = await call("agents.update", { agentId: agent.id, spec: { instructions: "Be brief" } });
        expect(same.revisionCreated).toBe(false);

        const diff = await call("revisions.diff", { fromRevisionId: revision.id, toRevisionId: updated.revision.id });
        expect(diff.changes.map((c: any) => c.path).sort()).toEqual(["budget.timeoutSeconds", "instructions"]);

        await call("revisions.activate", { revisionId: revision.id });
        expect((await call("agents.get", { agentId: agent.id })).revision.number).toBe(1);
    });

    it("rejects invalid input and budgets below the runtime minimum", async () => {
        const { call } = boot();
        await expect(call("agents.create", {})).rejects.toThrow(/Invalid input/);
        await expect(call("agents.create", { name: "x", spec: { budget: { maxAiCredits: 5 } } })).rejects.toThrow(/Invalid input/);
    });

    it("runs an agent, records a trace and audits the call", async () => {
        const { call } = boot();
        const { agent } = await call("agents.create", { name: "Reader", spec: { ...sim, tools: ["view"] } });
        const run = await call<Run>("runs.start", { agentId: agent.id, prompt: "Summarise", waitSeconds: 10 });
        expect(run.status).toBe("succeeded");
        expect(run.usage.toolCalls).toBe(1);
        expect(run.usage.modelCalls).toBe(1);

        const { steps } = await call("runs.timeline", { runId: run.id });
        const tool = steps.find((s: any) => s.kind === "tool");
        expect(tool).toMatchObject({ title: "view", status: "ok" });
        expect(steps.some((s: any) => s.kind === "policy" && s.status === "ok")).toBe(true);

        const audit = await call("audit.list", {});
        expect(audit.map((a: any) => a.capability)).toEqual(["runs.start", "agents.create"]);
    });

    it("pauses for approval and continues on the decision", async () => {
        const { call } = boot();
        const { agent } = await call("agents.create", { name: "Writer", spec: { ...sim, tools: ["edit"] } });
        const waiting = await call<Run>("runs.start", { agentId: agent.id, prompt: "Fix typo", waitSeconds: 10 });
        expect(waiting.status).toBe("waiting_approval");
        const [approval] = await call<any[]>("approvals.list", {});
        expect(approval.summary).toContain("write: edit");

        await call("approvals.decide", { approvalId: approval.id, decision: "approve" });
        const done = await call<Run>("runs.wait", { runId: waiting.id, timeoutSeconds: 10 });
        expect(done.status).toBe("succeeded");
        await expect(call("approvals.decide", { approvalId: approval.id, decision: "deny" })).rejects.toThrow(/already approved/);
    });

    it("denies by policy, and explains failures", async () => {
        const { call } = boot();
        const { agent } = await call("agents.create", { name: "Observer", spec: { ...sim, tools: ["shell"], policy: { autonomy: "observe" } } });
        const run = await call<Run>("runs.start", { agentId: agent.id, prompt: "Deploy [fail]", waitSeconds: 10 });
        expect(run.status).toBe("failed");
        const why = await call("runs.explain_failure", { runId: run.id });
        expect(why.signals.join("\n")).toMatch(/Simulated failure/);
        expect(why.signals.join("\n")).toMatch(/Permission denied/);
        expect(why.suggestions.length).toBeGreaterThan(0);

        const replay = await call<Run>("runs.replay", { runId: run.id, waitSeconds: 10 });
        expect(replay.source).toMatchObject({ kind: "replay", replayOf: run.id });
    });

    it("fires triggers into runs and enforces concurrency keys", async () => {
        const { f, call } = boot();
        const { agent } = await call("agents.create", { name: "Hooked", spec: { ...sim, tools: ["edit"] } });
        const trigger = await call("triggers.create", { agentId: agent.id, name: "PR", config: { kind: "webhook", concurrencyKey: "pr" }, promptTemplate: "Review PR {{payload.pr}}" });
        expect(trigger.webhookUrl).toContain(`/hooks/${trigger.id}/`);

        const first = f.triggers.fire(trigger.id, { pr: 7 }, "webhook");
        expect(first.fired).toBe(true);
        await call("runs.wait", { runId: (first as any).run.id, timeoutSeconds: 5 });
        expect(f.triggers.fire(trigger.id, { pr: 7 }, "webhook")).toMatchObject({ fired: false });
        expect(f.triggers.fire(trigger.id, { pr: 8 }, "webhook").fired).toBe(true);

        await expect(call("triggers.create", { agentId: agent.id, name: "Bad", config: { kind: "schedule", cron: "not a cron" }, promptTemplate: "x" })).rejects.toThrow(/Invalid schedule/);
        const sched = await call("triggers.create", { agentId: agent.id, name: "Daily", config: { kind: "schedule", cron: "0 8 * * *" }, promptTemplate: "Daily" });
        expect(sched.nextRunAt).toBeTruthy();
        f.triggers.stop();
    });

    it("describes every capability with a JSON schema", () => {
        const { f } = boot();
        const caps = f.registry.describe();
        expect(caps.length).toBeGreaterThan(25);
        for (const c of caps) {
            expect(c.toolName).toMatch(/^[a-z_]+$/);
            expect(c.inputSchema.type).toBe("object");
        }
    });
});

describe("mock scenarios", () => {
    const run = async (scenario: string, spec: Record<string, unknown> = {}, prompt = "Do the thing") => {
        const { call } = boot();
        const { agent } = await call("agents.create", { name: scenario, spec: { mock: { scenario }, policy: { autonomy: "full" }, ...spec } });
        const result = await call<Run>("runs.start", { agentId: agent.id, prompt, waitSeconds: 10 });
        return { call, agent, result };
    };

    it("lists scenarios and plays each terminal one to its expected end", async () => {
        const { call } = boot();
        const names = (await call<any[]>("system.mock_scenarios")).map((s) => s.name);
        expect(names).toEqual(expect.arrayContaining(["auto", "happy", "needs-approval", "slow", "tool-failure", "flaky", "timeout", "over-budget", "sub-agents", "bad-output", "random"]));
        for (const [scenario, status] of [["happy", "succeeded"], ["slow", "succeeded"], ["tool-failure", "succeeded"], ["sub-agents", "succeeded"], ["flaky", "failed"], ["over-budget", "failed"]] as const) {
            expect((await run(scenario)).result.status, scenario).toBe(status);
        }
    });

    it("reports progress stages in the timeline", async () => {
        const { call, result } = await run("slow");
        const { steps } = await call("runs.timeline", { runId: result.id });
        const stages = steps.filter((s: any) => s.kind === "progress");
        expect(stages).toHaveLength(8);
        expect(stages[7].title).toMatch(/^8 of 8/);
    });

    it("stops for approval under the default guardrails", async () => {
        const { call, result } = await run("needs-approval", { policy: { autonomy: "act" } });
        expect(result.status).toBe("waiting_approval");
        const [approval] = await call<any[]>("approvals.list", { runId: result.id });
        expect(approval.summary).toContain("git push");
    });

    it("succeeds when a flaky run is replayed", async () => {
        const { call, result } = await run("flaky");
        expect(result.error).toMatch(/ECONNRESET/);
        expect((await call<Run>("runs.replay", { runId: result.id, waitSeconds: 10 })).status).toBe("succeeded");
    });

    it("fails a result that breaks the result shape", async () => {
        const shape = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
        const bad = await run("bad-output", { outputSchema: shape });
        expect(bad.result.status).toBe("failed");
        expect(bad.result.error).toMatch(/result shape/);
        const good = await run("happy", { outputSchema: shape });
        expect(JSON.parse(good.result.output!)).toHaveProperty("verdict");
    });

    it("lets a prompt tag override the agent's scenario", async () => {
        const tagged = await run("happy", {}, "Sync orders [mock:flaky]");
        expect(tagged.result.status).toBe("failed");
    });

    it("hangs until stopped in the timeout scenario", async () => {
        const { call } = boot();
        const { agent } = await call("agents.create", { name: "hang", spec: { mock: { scenario: "timeout" }, policy: { autonomy: "full" } } });
        const started = await call<Run>("runs.start", { agentId: agent.id, prompt: "Run tests" });
        await new Promise((r) => setTimeout(r, 30));
        expect((await call("runs.get", { runId: started.id })).run.status).toBe("running");
        await call("runs.cancel", { runId: started.id });
        expect((await call<Run>("runs.wait", { runId: started.id, timeoutSeconds: 5 })).status).toBe("cancelled");
    });
});

describe("vault", () => {
    it("seals, resolves references and scrubs", () => {
        const { f } = boot();
        f.vault.set("api-key", "s3cr3t-value-123");
        const sealed = f.vault.seal("hello");
        expect(sealed).toMatch(/^enc:v1:/);
        expect(f.vault.unseal(sealed)).toBe("hello");
        expect(f.vault.unseal("plain, stored before the vault")).toBe("plain, stored before the vault");
        expect(f.vault.resolve("Bearer {{secret:api-key}}")).toBe("Bearer s3cr3t-value-123");
        expect(() => f.vault.resolve("{{secret:nope}}")).toThrow(/does not exist/);
        expect(f.vault.scrub("token=s3cr3t-value-123;")).toBe("token=«secret:api-key»;");
        expect(f.vault.scrubData({ a: ["x s3cr3t-value-123"] })).toEqual({ a: ["x «secret:api-key»"] });
        expect(f.vault.list()[0]).toMatchObject({ name: "api-key" });
        expect(Object.values(f.vault.list()[0]!).join()).not.toContain("s3cr3t");

        // A different key cannot read what this one sealed.
        const other = boot();
        expect(() => other.f.vault.unseal(sealed)).toThrow(/cannot be decrypted/);
    });
});

describe("getting started", () => {
    const step = (status: any, id: string) => status.steps.find((s: any) => s.id === id);

    it("ticks each step off from what is really set up", async () => {
        const { f, call } = boot();
        let status = await call("setup.status");
        expect(status).toMatchObject({ requiredDone: 0, requiredTotal: 4, next: "agent", hidden: false, samples: null });

        const templates = await call<any[]>("agents.templates");
        expect(templates.length).toBeGreaterThanOrEqual(4);
        for (const t of templates) expect(t.spec).toMatchObject({ runtime: "simulated", policy: { autonomy: "propose" } });
        const summary = templates.find((t) => t.id === "ticket-summary")!;
        const { agent } = await call("agents.create", { name: summary.name, description: summary.description, spec: summary.spec });
        status = await call("setup.status");
        expect(step(status, "agent").done).toBe(true);
        expect(status.next).toBe("run");
        expect(step(status, "run").path).toBe(`/agents/${agent.id}`);

        // The example task names a real practice ticket, and a template's first run stops to ask before it writes.
        const example = await call("agents.example_task", { agentId: agent.id });
        expect(example.ticketKey).toMatch(/^[A-Z]+-\d+$/);
        expect(example.prompt).toContain(example.ticketKey);
        const run = await call<Run>("runs.start", { agentId: agent.id, prompt: example.prompt, waitSeconds: 10 });
        expect(run.status).toBe("waiting_approval");
        status = await call("setup.status");
        expect(status.next).toBe("intake");

        await call("jira.configure", { enabled: true });
        await call("routing.create", { name: "All tickets", agentId: agent.id });
        status = await call("setup.status");
        expect(status).toMatchObject({ requiredDone: 4, next: null });
        expect(step(status, "model").done).toBe(false);

        // The first call from an MCP client ticks the MCP step.
        await f.registry.invoke("system.info", {}, { kind: "mcp", id: "test-client" });
        expect(step(await call("setup.status"), "mcp").done).toBe(true);

        await call("setup.hide", { hidden: true });
        expect((await call("setup.status")).hidden).toBe(true);
        await f.stop();
    });

    it("loads sample data that does not count as done, and removes it again", async () => {
        const { f, call } = boot();
        const loaded = await call("samples.load");
        expect(loaded).toMatchObject({ agents: 9, intakeSwitchedOn: true });
        await expect(call("samples.load")).rejects.toThrow(/already loaded/);
        expect((await call<any[]>("agents.list")).length).toBe(9);
        expect((await call<any[]>("routing.list")).length).toBe(loaded.rules);

        let status = await call("setup.status");
        expect(status).toMatchObject({ requiredDone: 0, next: "agent", samples: { agents: 9 } });
        expect(step(status, "notify").done).toBe(false);

        const { agent } = await call("agents.create", { name: "Mine", spec: sim });
        await call("samples.remove");
        expect((await call<any[]>("agents.list")).map((a) => a.name)).toEqual(["Mine"]);
        expect(await call<any[]>("routing.list")).toEqual([]);
        expect(await call<any[]>("channels.list")).toEqual([]);
        expect((await call("jira.settings")).enabled).toBe(false);
        status = await call("setup.status");
        expect(status.samples).toBeNull();
        expect(step(status, "run").path).toBe(`/agents/${agent.id}`);
        await expect(call("samples.remove")).rejects.toThrow(/No sample data/);
        await f.stop();
    });
});

describe("teams flows", () => {
    it("turns channels of the retired Teams bot into flow channels that wait for an address", async () => {
        const { f, call } = boot();
        f.store.db.prepare("INSERT INTO channels (id, name, kind, webhook_url, enabled, created_at) VALUES (?,?,?,?,?,?)").run("chn_oldbot", "Approvals (bot)", "teams_bot", "19:conversation@thread.tacv2", 1, new Date().toISOString());
        f.store.db.exec("CREATE TABLE IF NOT EXISTS bot_cards (activity_id TEXT)");
        new NotifyHub(f.store, f.bus, { baseUrl: "http://localhost:0", vault: f.vault });
        const [old] = (await call<any[]>("channels.list")).filter((c) => c.id === "chn_oldbot");
        expect(old).toMatchObject({ kind: "teams_flow", enabled: false, address: expect.stringMatching(/No address/) });
        expect(f.store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'bot_cards'").get()).toBeUndefined();
        await expect(call("channels.update", { channelId: old.id, enabled: true })).rejects.toThrow(/address/);
        await f.stop();
    });
});

describe("connections", () => {
    const toolSteps = async (call: any, runId: string) => (await call("runs.timeline", { runId })).steps.filter((s: any) => s.kind === "tool");

    it("matches command rules word by word", async () => {
        const { commandMatches, cliDecision, splitArgs } = await import("./index.ts");
        expect(splitArgs(`group list --query "[].name" -o 'table'`)).toEqual(["group", "list", "--query", "[].name", "-o", "table"]);
        expect(commandMatches("az * list", ["az", "group", "list", "--output", "table"])).toBe(true);
        expect(commandMatches("az * list", ["az", "group", "create", "--tags", "list"])).toBe(false);
        const rules = { allow: ["az * list"], ask: [], deny: ["az * delete"] };
        expect(cliDecision(rules, ["az", "group", "delete", "--name", "x"])?.action).toBe("deny");
        expect(cliDecision(rules, ["az", "vm", "start"])).toBeNull();
    });

    it("runs a connected command-line tool under its own rules", async () => {
        const { f, call } = boot();
        const presets = await call<any[]>("connections.presets");
        expect(presets.map((p) => p.id)).toEqual(expect.arrayContaining(["jira", "confluence-dc", "azure-cli", "power-platform-cli", "azure-mcp", "custom-cli", "custom-mcp"]));
        // `node` stands in for az or pac: it is on every machine that runs these tests.
        const node = await call("connections.create", { name: "Node", preset: "custom-cli", values: { command: process.execPath, testArgs: "--version" }, rules: { allow: ["* --version"], ask: [], deny: ["* -e"] } });
        expect(node.toolName).toBe("run_node");
        expect(await call("connections.test", { connectionId: node.id })).toMatchObject({ ok: true });

        const { agent } = await call("agents.create", { name: "Runner", spec: { ...sim, connections: [node.id] } });
        expect((await call<any[]>("connections.list"))[0].usedBy).toEqual([{ id: agent.id, name: "Runner" }]);

        // Allowed by the connection's rule: really runs, without a person.
        const allowed = await call<Run>("runs.start", { agentId: agent.id, prompt: "Which version?\n$ --version", waitSeconds: 10 });
        expect(allowed.status).toBe("succeeded");
        const [ran] = await toolSteps(call, allowed.id);
        expect(ran).toMatchObject({ title: "run_node", status: "ok" });
        expect(JSON.stringify(ran)).toContain(process.version);

        // Refused by the connection's rule.
        const refused = await call<Run>("runs.start", { agentId: agent.id, prompt: "$ -e 1", waitSeconds: 10 });
        expect(JSON.stringify(await toolSteps(call, refused.id))).toContain("Permission denied");

        // Not covered by any rule: the agent's autonomy decides ("propose" asks).
        const asked = await call<Run>("runs.start", { agentId: agent.id, prompt: "$ --help", waitSeconds: 10 });
        expect(asked.status).toBe("waiting_approval");
        await call("runs.cancel", { runId: asked.id });

        // Anything a shell would act on is refused before it runs.
        const chained = await call<Run>("runs.start", { agentId: agent.id, prompt: "$ --version && whoami", waitSeconds: 10 });
        expect(JSON.stringify(await toolSteps(call, chained.id))).toMatch(/character a shell would act on/);

        await expect(call("connections.delete", { connectionId: node.id })).rejects.toThrow(/Used by Runner/);
        await f.stop();
    });

    it("gives agents MCP servers and Jira tools with the connection's rules", async () => {
        const { f, call } = boot();
        await call("secrets.set", { name: "conf-token", secretValue: "pat-123456789" });
        await expect(call("connections.create", { name: "Docs", preset: "confluence-dc", values: { url: "https://confluence.example.test", token: "missing" } })).rejects.toThrow(/does not exist/);
        const docs = await call("connections.create", { name: "Docs", preset: "confluence-dc", values: { url: "https://confluence.example.test", token: "conf-token", spaces: "ENG" }, rules: { allow: [], ask: [], deny: ["confluence_create_page"] } });
        expect(docs.mcp).toMatchObject({ type: "stdio", command: "uvx", env: { CONFLUENCE_PERSONAL_TOKEN: "{{secret:conf-token}}", CONFLUENCE_SPACES_FILTER: "ENG", READ_ONLY_MODE: "true" } });
        expect((await call("secrets.list")).secrets.find((s: any) => s.name === "conf-token").usedBy).toContain("Connection: Docs");
        const jira = await call("connections.create", { name: "Jira", preset: "jira", values: { writes: true } });

        const { agent } = await call("agents.create", { name: "Reader", spec: { ...sim, policy: { autonomy: "act" }, connections: [docs.id, jira.id, "con_gone"] } });
        const applied = f.connections.apply(f.store.getRevision(agent.activeRevisionId)!.spec);
        expect(Object.keys(applied.spec.mcpServers)).toEqual(["docs"]);
        expect(applied.spec.tools).toEqual(expect.arrayContaining(["jira_get_issue", "jira_add_comment"]));
        expect(applied.spec.policy.rules).toEqual(expect.arrayContaining([expect.objectContaining({ match: "mcp:docs-confluence_create_page", action: "deny" }), expect.objectContaining({ match: "jira_add_comment", action: "ask" })]));
        expect(applied.missing).toEqual(["con_gone"]);

        // The trace names the connections a run used, and the ones that no longer exist.
        const run = await call<Run>("runs.start", { agentId: agent.id, prompt: "Hello", waitSeconds: 10 });
        const { events } = await call("runs.events", { runId: run.id });
        expect(events.find((e: any) => e.type === "foreman.run_started").data).toMatchObject({ connections: ["Docs", "Jira"], missingConnections: ["con_gone"] });
        await f.stop();
    });
});

describe("tools catalog", () => {
    it("groups every integration with its settings, tools and agents", async () => {
        const f = createForeman({ dataDir: "", baseUrl: "http://localhost:0", memory: true, simulatedStepDelayMs: 0, probeMcp: async () => [{ name: "get_me", description: "Who the token belongs to", readOnly: true }, { name: "list_issues" }] });
        f.start();
        const call = <T = any>(name: string, input?: unknown) => f.registry.invoke(name, input, user) as Promise<T>;
        const byId = async () => Object.fromEntries((await call<any[]>("tools.catalog")).map((i) => [i.id, i]));

        let all = await byId();
        expect(Object.keys(all)).toEqual(["powerplatform", "jira", "confluence", "github", "teams", "mcp", "other"]);
        expect(all.powerplatform).toMatchObject({ state: "practice", agents: [] });
        expect(all.powerplatform.tools.find((t: any) => t.name === "pp_env_delete")).toMatchObject({ effect: "destructive", source: "Foreman" });
        expect(all.jira.tools.map((t: any) => [t.name, t.effect])).toEqual(expect.arrayContaining([["jira_search", "read"], ["jira_transition", "change"]]));
        expect(all.github).toMatchObject({ state: "not_set_up", tools: [], presets: ["github-mcp", "github-cli"] });

        // GitHub's MCP server: its tools are known only after a test has started it.
        await call("secrets.set", { name: "gh-token", secretValue: "github_pat_1234567890" });
        // The runtime's own unguarded GitHub server is switched off by this name; a connection never takes it.
        expect((await call("connections.create", { name: "GitHub (MCP server)", preset: "github-mcp", values: { token: "gh-token" } })).key).toBe("github-mcp-server-2");
        await call("connections.delete", { connectionId: "github-mcp-server-2" });
        const mcp = await call("connections.create", { name: "GitHub", preset: "github-mcp", values: { token: "gh-token", toolsets: "issues" } });
        expect(mcp.mcp).toMatchObject({ type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer {{secret:gh-token}}", "X-MCP-Toolsets": "issues", "X-MCP-Readonly": "true" } });
        const cli = await call("connections.create", { name: "gh", preset: "github-cli", values: { token: "gh-token" } });
        expect(cli.cli).toMatchObject({ command: "gh", env: { GH_TOKEN: "{{secret:gh-token}}" } });
        all = await byId();
        expect(all.github).toMatchObject({ state: "ready", tools: [{ name: "run_gh", effect: "change", source: "gh" }] });
        expect(all.github.toolsNote).toMatch(/Press Test on “GitHub”/);
        expect(await call("connections.test", { connectionId: mcp.id })).toMatchObject({ ok: true, tools: ["get_me", "list_issues"] });
        all = await byId();
        expect(all.github.tools.map((t: any) => [t.name, t.effect])).toEqual([["get_me", "read"], ["list_issues", null], ["run_gh", "change"]]);
        expect(all.github.tools[0].description).toBe("Who the token belongs to");
        expect(all.github.toolsNote).toBeNull();
        expect(all.other.connections).toEqual([]);

        // Agents are listed under what they use; nothing secret is ever in the catalog.
        const { agent } = await call("agents.create", { name: "Triage", spec: { ...sim, tools: ["pp_env_list"], connections: [cli.id] } });
        all = await byId();
        expect(all.powerplatform.agents).toEqual([{ id: agent.id, name: "Triage" }]);
        expect(all.github.agents).toEqual([{ id: agent.id, name: "Triage" }]);
        expect(JSON.stringify(all)).not.toContain("github_pat_1234567890");

        // A Teams flow channel that lost its address needs attention.
        await call("channels.create", { name: "Approvals", kind: "teams_flow", webhookUrl: "https://example.test/flow?sig=abc" });
        expect((await byId()).teams).toMatchObject({ state: "ready" });
        f.store.db.prepare("UPDATE channels SET webhook_url = '' WHERE name = 'Approvals'").run();
        expect((await byId()).teams).toMatchObject({ state: "attention", stateText: expect.stringContaining("needs a flow address") });
        expect((await call<any[]>("tools.catalog", { id: "teams" })).map((i) => i.id)).toEqual(["teams"]);

        await call("connections.delete", { connectionId: mcp.id });
        expect(f.connections.knownTools(mcp.id)).toBeNull();
        await f.stop();
    });

    it("connects hosted and custom MCP servers, with their read-only tools allowed", async () => {
        const { f, call } = boot();
        const learn = await call("connections.create", { name: "Microsoft Learn", preset: "microsoft-learn", values: { maxTokenBudget: "2000" } });
        expect(learn.mcp).toEqual({ type: "http", url: "https://learn.microsoft.com/api/mcp?maxTokenBudget=2000", headers: {} });
        await expect(call("connections.create", { name: "Learn", preset: "microsoft-learn", values: { maxTokenBudget: "lots" } })).rejects.toThrow(/whole number/);
        const mrc = await call("connections.create", { name: "Release notes", preset: "microsoft-release-communications" });
        expect(mrc.mcp).toMatchObject({ type: "http", url: "https://www.microsoft.com/releasecommunications/mcp" });

        // A custom server: the key goes in the header or variable named, and "only read" tools are allowed.
        await call("secrets.set", { name: "vendor-key", secretValue: "k-123456789" });
        const vendor = await call("connections.create", { name: "Vendor", preset: "custom-mcp", values: { url: "https://mcp.vendor.example/mcp", token: "vendor-key", tokenIn: "X-Api-Key", readTools: "search_*, get_item" } });
        expect(vendor.mcp.headers).toEqual({ "X-Api-Key": "{{secret:vendor-key}}" });
        expect(vendor.rules.allow).toEqual(["search_*", "get_item"]);
        const bearer = await call("connections.create", { name: "Bearer", preset: "custom-mcp", values: { url: "https://mcp.vendor.example/mcp", token: "vendor-key" } });
        expect(bearer.mcp.headers).toEqual({ Authorization: "Bearer {{secret:vendor-key}}" });
        const local = await call("connections.create", { name: "Local", preset: "custom-mcp", values: { command: "npx", args: "-y @vendor/mcp", token: "vendor-key", tokenIn: "VENDOR_KEY" } });
        expect(local.mcp).toMatchObject({ type: "stdio", command: "npx", args: ["-y", "@vendor/mcp"], env: { VENDOR_KEY: "{{secret:vendor-key}}" } });
        await expect(call("connections.create", { name: "X", preset: "custom-mcp", values: {} })).rejects.toThrow(/address, or the program/);
        await expect(call("connections.create", { name: "X", preset: "custom-mcp", values: { command: "npx", token: "vendor-key" } })).rejects.toThrow(/environment variable/);
        await expect(call("connections.create", { name: "X", preset: "custom-mcp", values: { url: "ftp://x" } })).rejects.toThrow(/https:\/\//);

        const { agent } = await call("agents.create", { name: "Researcher", spec: { ...sim, connections: [learn.id, vendor.id] } });
        const applied = f.connections.apply(f.store.getRevision(agent.activeRevisionId)!.spec);
        expect(applied.spec.policy.rules).toEqual(expect.arrayContaining([expect.objectContaining({ match: "mcp:microsoft-learn-*", action: "allow" }), expect.objectContaining({ match: "mcp:vendor-search_*", action: "allow" })]));

        // Tools as a test listed them, with what the connection's rules say about each.
        f.connections.rememberTools(learn.id, [{ name: "microsoft_docs_search", description: "Search Microsoft Learn" }]);
        f.connections.rememberTools(vendor.id, [{ name: "search_items" }, { name: "delete_item", destructive: true }]);
        const mcpGroup = (await call<any[]>("tools.catalog", { id: "mcp" }))[0];
        expect(mcpGroup.tools.map((t: any) => [t.name, t.effect, t.rule])).toEqual([["microsoft_docs_search", null, "allow"], ["search_items", null, "allow"], ["delete_item", "destructive", null]]);
        expect(mcpGroup.connections.map((c: any) => c.name)).toEqual(["Microsoft Learn", "Release notes", "Vendor", "Bearer", "Local"]);
        expect(mcpGroup.agents).toEqual([{ id: agent.id, name: "Researcher" }]);
        expect(JSON.stringify(mcpGroup)).not.toContain("k-123456789");
        await f.stop();
    });
});

describe("power platform", () => {
    const base = { rules: [], approvalTimeoutSeconds: 60 };
    const sub = (targets: string[]) => ({ kind: "destructive", toolName: "pp_env_reset", targets });

    it("matches rules against the environment, and never lets a preset destroy", () => {
        expect(evaluatePolicy({ ...base, autonomy: "act" }, sub(["sandbox"])).action).toBe("deny");
        expect(evaluatePolicy({ ...base, autonomy: "full" }, sub(["sandbox"])).action).toBe("allow");
        const policy = { ...base, autonomy: "full" as const, rules: [{ match: "*@production", action: "deny" as const }, { match: "pp_env_reset@sandbox", action: "ask" as const }, { match: "destructive@group:HR", action: "allow" as const }] };
        expect(evaluatePolicy(policy, sub(["production", "group:Finance"])).action).toBe("deny");
        expect(evaluatePolicy(policy, sub(["sandbox", "group:HR"])).action).toBe("ask");
        expect(evaluatePolicy(policy, sub(["developer", "group:HR"])).action).toBe("allow");
        // A plain pattern still applies whatever the target, and "*" does not swallow the targeted forms.
        expect(evaluatePolicy({ ...policy, rules: [{ match: "pp_env_reset", action: "ask" }] }, sub(["production"])).action).toBe("ask");
        expect(evaluatePolicy({ ...base, autonomy: "act", rules: [{ match: "*@sandbox", action: "allow" }] }, { kind: "custom-tool", toolName: "x" }).action).toBe("allow");
    });

    const agent = async (call: ReturnType<typeof boot>["call"], spec: Record<string, unknown>) => (await call("agents.create", { name: `pp ${Math.random()}`, spec: { ...sim, ...spec } })).agent;

    it("reads the practice tenant with the reader identity only", async () => {
        const { f, call } = boot();
        const template = (await call<any[]>("agents.templates")).find((t) => t.id === "pp-governance-report")!;
        const a = await agent(call, template.spec);
        f.powerPlatform.mock.calls.length = 0;
        const run = await call<Run>("runs.start", { agentId: a.id, prompt: "Weekly report", waitSeconds: 10 });
        expect(run.status).toBe("succeeded");
        const { steps } = await call("runs.timeline", { runId: run.id });
        expect(steps.filter((s: any) => s.kind === "tool" && s.status === "ok").length).toBeGreaterThanOrEqual(5);
        const signedBy = new Set(f.powerPlatform.mock.calls.filter((c) => c.clientId).map((c) => c.clientId));
        expect([...signedBy]).toEqual(["mock-reader"]);
        const settings = await call("powerplatform.settings");
        expect(settings).toMatchObject({ usingPracticeTenant: true, identities: { reader: { ok: true }, operator: { ok: true } } });
        expect(settings.agents.find((x: any) => x.agentId === a.id)).toMatchObject({ connection: "reader", canChange: false });
        await f.stop();
    });

    it("asks before giving a role, names it plainly, and never gives System Administrator", async () => {
        const { f, call } = boot();
        const template = (await call<any[]>("agents.templates")).find((t) => t.id === "pp-access-request")!;
        const a = await agent(call, template.spec);
        const carla = () => f.powerPlatform.mock.find("HR Dev")!.users.find((u) => u.domainname === "carla.ruiz@contoso.test")!;
        expect(carla().roles).toEqual([]);

        const example = await call("agents.example_task", { agentId: a.id });
        const run = await call<Run>("runs.start", { agentId: a.id, prompt: example.prompt, waitSeconds: 10 });
        expect(run.status).toBe("waiting_approval");
        const [approval] = await call<any[]>("approvals.list", { runId: run.id });
        expect(approval.summary).toBe("Power Platform: give a security role — Give Carla Ruiz (carla.ruiz@contoso.test) the role Environment Maker in HR Dev (sandbox, group HR)");
        expect((approval.request as any).targets).toEqual(expect.arrayContaining(["sandbox", "group:HR", "role:Environment Maker"]));
        expect(carla().roles).toEqual([]);
        await call("approvals.decide", { approvalId: approval.id, decision: "approve" });
        expect((await call<Run>("runs.wait", { runId: run.id, timeoutSeconds: 10 })).status).toBe("succeeded");
        expect(carla().roles).toEqual(["Environment Maker"]);
        expect(f.powerPlatform.mock.calls.some((c) => c.method === "POST" && c.path.includes("systemuserroles_association") && c.clientId === "mock-operator")).toBe(true);

        const sysadmin = await call<Run>("runs.start", { agentId: a.id, prompt: "User: carla.ruiz@contoso.test\nEnvironment: HR Dev\nRole: System Administrator", waitSeconds: 10 });
        expect(sysadmin.status).toBe("succeeded");
        const explained = await call("runs.timeline", { runId: sysadmin.id });
        expect(JSON.stringify(explained)).toMatch(/pp_access_grant@role:System Administrator/);
        expect(carla().roles).not.toContain("System Administrator");
        await f.stop();
    });

    it("refuses changes to protected environments and to agents on the read-only connection", async () => {
        const { f, call } = boot();
        const template = (await call<any[]>("agents.templates")).find((t) => t.id === "pp-maintenance")!;
        const maint = await agent(call, { ...template.spec, policy: { autonomy: "act", rules: [{ match: "pp_env_reset@sandbox", action: "allow" }] } });
        const prod = f.powerPlatform.mock.find("Finance Production")!;
        const before = prod.users.length;
        const run = await call<Run>("runs.start", { agentId: maint.id, prompt: "Environment: Finance Production", waitSeconds: 10 });
        expect(run.status).toBe("succeeded");
        const events = await call("runs.events", { runId: run.id, limit: 500 });
        const reset = events.events.find((e: any) => e.type === "tool.execution_complete" && e.data.toolName === "pp_env_reset");
        expect(reset.data.error.message).toMatch(/^Refused: Finance Production is a production environment/);
        expect(await call<any[]>("approvals.list", { runId: run.id })).toEqual([]);
        expect(prod.users.length).toBe(before);
        // The backup ran: it changes nothing in the environment, so protection allows it.
        expect(prod.backups[0]!.label).toMatch(/Simulated backup/);

        // A person can protect any environment by name; the same sandbox reset is then refused.
        await call("powerplatform.protect", { environment: "HR Dev" });
        const hr = await call<Run>("runs.start", { agentId: maint.id, prompt: "Environment: HR Dev", waitSeconds: 10 });
        expect(JSON.stringify(await call("runs.events", { runId: hr.id, limit: 500 }))).toMatch(/Refused: HR Dev is on the list of protected environments/);
        await call("powerplatform.protect", { environment: "HR Dev", protected: false });
        const hr2 = await call<Run>("runs.start", { agentId: maint.id, prompt: "Environment: HR Dev", waitSeconds: 10 });
        expect(JSON.stringify(await call("runs.events", { runId: hr2.id, limit: 500 }))).toMatch(/Reset HR Dev: done/);

        const reader = await agent(call, { tools: ["pp_env_create"], policy: { autonomy: "full" }, mock: { scenario: "pp-environment-request" } });
        const refused = await call<Run>("runs.start", { agentId: reader.id, prompt: "Name: Should Not Exist", waitSeconds: 10 });
        expect(JSON.stringify(await call("runs.events", { runId: refused.id, limit: 500 }))).toMatch(/read-only Power Platform connection/);
        expect(f.powerPlatform.mock.find("Should Not Exist")).toBeUndefined();
        await f.stop();
    });

    it("creates an environment, follows long operations and validates its settings", async () => {
        const { f, call } = boot();
        const creator = await agent(call, { tools: ["pp_env_list", "pp_env_create"], powerPlatform: { connection: "operator" }, policy: { autonomy: "act" }, mock: { scenario: "pp-environment-request" } });
        const run = await call<Run>("runs.start", { agentId: creator.id, prompt: "Name: Atlas Dev\nEnvironment type: Sandbox\nGroup: Sandboxes", waitSeconds: 10 });
        expect(run.status).toBe("succeeded");
        const listed = await call("powerplatform.environments");
        expect(listed.environments.find((e: any) => e.displayName === "Atlas Dev")).toMatchObject({ type: "Sandbox", groupName: "Sandboxes", protected: null });
        // Asking for a group that does not exist fails before anyone is asked, with the groups that do.
        const bad = await call<Run>("runs.start", { agentId: creator.id, prompt: "Name: Nowhere\nGroup: Marketing", waitSeconds: 10 });
        expect(JSON.stringify(await call("runs.events", { runId: bad.id, limit: 500 }))).toMatch(/No environment group called \\"Marketing\\". Groups: Finance, HR, Sandboxes/);

        // A slow operation hands back its id instead of holding the run.
        f.powerPlatform.mock.opDelayMs = 60_000;
        await call("powerplatform.configure", { waitSeconds: 0 });
        const slow = await call<Run>("runs.start", { agentId: creator.id, prompt: "Name: Slow One", waitSeconds: 10 });
        expect(JSON.stringify(await call("runs.events", { runId: slow.id, limit: 500 }))).toMatch(/still InProgress after 0s\. Check later with pp_operations/);

        await expect(call("powerplatform.configure", { reader: { secretName: "missing" } })).rejects.toThrow(/Secret "missing" does not exist/);
        await expect(call("powerplatform.configure", { apiUrl: "api.powerplatform.com" })).rejects.toThrow(/must start with http/);
        await call("powerplatform.configure", { protectProduction: false });
        expect((await call("powerplatform.environments")).environments.find((e: any) => e.displayName === "Finance Production").protected).toBeNull();
        await f.stop();
    });
});

describe("view-only access", () => {
    const viewer: Actor = { kind: "user", id: "Viv Viewer · 00000000-0000-0000-0000-0000000000v1", canEdit: false };

    it("lets a viewer call exactly the viewable capabilities, and audits refusals", async () => {
        const { f, call } = boot();
        const { agent } = await call("agents.create", { name: "Watched" });
        await call("triggers.create", { agentId: agent.id, name: "hook", config: { kind: "webhook" }, promptTemplate: "Go" });
        const caps = f.registry.describe();
        expect(caps.filter((c) => c.viewable).every((c) => c.readOnly)).toBe(true);
        expect(caps.find((c) => c.name === "runs.wait")!.viewable).toBe(false);
        expect(caps.find((c) => c.name === "work.list")!.viewable).toBe(true);

        for (const cap of caps.filter((c) => !c.viewable)) {
            await expect(f.registry.invoke(cap.name, {}, viewer), cap.name).rejects.toMatchObject({ code: "forbidden" });
        }
        await expect(f.registry.invoke("agents.list", {}, viewer)).resolves.toHaveLength(1);
        await expect(f.registry.invoke("agents.create", { name: "Nope" }, viewer)).rejects.toThrow(/view-only access/);

        const refused = f.store.listAudit(500).filter((a: any) => a.actor === `user:${viewer.id}`);
        expect(refused.length).toBe(caps.filter((c) => !c.viewable).length + 1);
        expect(refused.every((a: any) => !a.ok)).toBe(true);
        await f.stop();
    });

    it("hides webhook secrets from a viewer and says who is calling", async () => {
        const { f, call } = boot();
        const { agent } = await call("agents.create", { name: "Hooked" });
        await call("triggers.create", { agentId: agent.id, name: "hook", config: { kind: "webhook" }, promptTemplate: "Go" });
        const [mine] = await call("triggers.list", { agentId: agent.id });
        expect(mine.webhookUrl).toMatch(/\/hooks\//);
        const [theirs] = (await f.registry.invoke("triggers.list", { agentId: agent.id }, viewer)) as any[];
        expect(theirs.webhookUrl).toBeNull();
        expect(theirs.secret).toBe("");
        expect(((await f.registry.invoke("jira.webhook", {}, viewer)) as any).url).toBeNull();
        expect((await call("jira.webhook")).url).toMatch(/\/hooks\/jira\//);

        expect(await f.registry.invoke("system.whoami", {}, viewer)).toMatchObject({ name: "Viv Viewer", canEdit: false, signOutUrl: null });
        expect(await call("system.whoami")).toMatchObject({ actor: "user:test", canEdit: true });
        await f.stop();
    });
});
