import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CopilotRuntime } from "@foreman/runtime-copilot";
import { buildApp } from "./app.ts";
import { acquireInstanceLock } from "./lock.ts";
import { backupNow } from "./backup.ts";
import { DatabaseSync } from "node:sqlite";

const TOKEN = "test-token";
const VIEW_TOKEN = "view-token";
let base: string;
let close: () => Promise<void>;
let mcp: Client;
let foreman: Awaited<ReturnType<typeof buildApp>>["foreman"];

const rpc = async (name: string, input: unknown = {}, token = TOKEN) => {
    const res = await fetch(`${base}/api/rpc/${name}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(input) });
    return { status: res.status, body: (await res.json()) as any };
};
const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await mcp.callTool({ name, arguments: args })) as any;
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text);
};

beforeAll(async () => {
    const built = await buildApp({ dataDir: "", baseUrl: "http://test", memory: true, simulatedStepDelayMs: 0, token: TOKEN, viewToken: VIEW_TOKEN, notifyRetryDelaysMs: [5, 5], flowPollMs: [20, 60], runtimes: [new CopilotRuntime({ dataDir: mkdtempSync(join(tmpdir(), "foreman-test-")) })] });
    const { app } = built;
    foreman = built.foreman;
    foreman.start();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address() as { port: number };
    base = `http://127.0.0.1:${address.port}`;
    mcp = new Client({ name: "test-client", version: "1.0.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}`, "x-foreman-client": "test-client" } } }));
    close = async () => {
        await mcp.close();
        await app.close();
        await foreman.stop();
    };
});
afterAll(() => close());

describe("http api", () => {
    it("requires the bearer token", async () => {
        expect((await rpc("agents.list", {}, "wrong")).status).toBe(401);
        expect((await rpc("agents.list")).status).toBe(200);
    });
    it("maps capability errors to status codes", async () => {
        expect((await rpc("agents.get", { agentId: "nope" })).status).toBe(404);
        expect((await rpc("agents.create", {})).status).toBe(400);
        expect((await rpc("does.not.exist")).status).toBe(404);
    });
});

describe("mcp", () => {
    it("exposes exactly the capabilities the API exposes", async () => {
        const caps = (await (await fetch(`${base}/api/capabilities`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as any[];
        const { tools } = await mcp.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual(caps.map((c) => c.toolName).sort());
        const archive = tools.find((t) => t.name === "agents_archive")!;
        expect(archive.annotations?.destructiveHint).toBe(true);
        expect(tools.find((t) => t.name === "runs_timeline")!.annotations?.readOnlyHint).toBe(true);
    });

    it("builds, runs, approves and debugs an agent using MCP alone", async () => {
        const { agent } = await tool("agents_create", { name: "MCP built", spec: { runtime: "simulated", tools: ["view", "edit"] } });
        const trigger = await tool("triggers_create", { agentId: agent.id, name: "hook", config: { kind: "webhook" }, promptTemplate: "Handle {{payload.title}}" });

        const hook = await fetch(trigger.webhookUrl.replace("http://test", base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Broken build" }) });
        expect(hook.status).toBe(202);
        const { runId } = (await hook.json()) as any;

        const waiting = await tool("runs_wait", { runId, timeoutSeconds: 10 });
        expect(waiting.status).toBe("waiting_approval");
        expect(waiting.prompt).toContain("Handle Broken build");
        const [approval] = await tool("approvals_list", { runId });
        await tool("approvals_decide", { approvalId: approval.id, decision: "deny", reason: "not now" });
        const done = await tool("runs_wait", { runId, timeoutSeconds: 10 });
        expect(done.status).toBe("succeeded");

        const why = await tool("runs_explain_failure", { runId });
        expect(why.signals.join("\n")).toMatch(/Not approved|Permission denied/);

        const audit = await tool("audit_list", { limit: 10 });
        expect(audit.find((a: any) => a.capability === "approvals.decide").actor).toBe("mcp:test-client");
    });

    it("rejects a wrong webhook secret", async () => {
        const res = await fetch(`${base}/hooks/trg_missing/nope`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        expect(res.status).toBe(404);
    });

    it("serves resources and prompts", async () => {
        const { resources } = await mcp.listResources();
        expect(resources.length).toBeGreaterThan(0);
        const read = await mcp.readResource({ uri: resources[0]!.uri });
        expect(JSON.parse((read.contents[0] as any).text).agent.id).toBeTruthy();
        const { prompts } = await mcp.listPrompts();
        expect(prompts.map((p) => p.name)).toContain("investigate-run");
        const prompt = await mcp.getPrompt({ name: "investigate-run", arguments: { runId: "run_1" } });
        expect((prompt.messages[0]!.content as any).text).toContain("run_1");
    });
});

describe("work queue", () => {
    const settle = async (key: string, states: string[], ms = 8000) => {
        const until = Date.now() + ms;
        for (;;) {
            const { item } = (await rpc("work.get", { itemId: key })).body.result;
            if (states.includes(item.state) || Date.now() > until) return item;
            await new Promise((r) => setTimeout(r, 25));
        }
    };

    it("takes tickets from Jira, routes, runs and tracks them", async () => {
        const agent = (await rpc("agents.create", { name: "Queue worker", spec: { policy: { autonomy: "act" }, mock: { scenario: "happy" } } })).body.result.agent;
        await rpc("jira.configure", { baseUrl: `${base}/mock/jira`, enabled: false, wipPerAgent: 1, jql: "labels = foreman AND status != Done" });

        // No rules yet: everything the filter matches lands in the inbox, and unlabelled tickets are left alone.
        const first = (await rpc("work.sync")).body.result;
        expect(first.added).toBe(14);
        expect((await rpc("work.sync")).body.result).toMatchObject({ added: 0, updated: 0 });
        expect((await rpc("work.stats")).body.result.byState.inbox).toBe(14);

        expect((await rpc("routing.test", { ticket: { project: "DOC", type: "Task" } })).body.result.outcome).toBe("inbox");
        const created = (await rpc("routing.create", { name: "Docs", match: { project: "doc" }, agentId: agent.id, review: true })).body.result;
        expect(created.inboxItemsRouted).toBe(2);

        // Both DOC tickets are routed, but the per-agent limit of 1 runs them one at a time.
        const doc = await tool("work_list", { project: "DOC" });
        expect(doc).toHaveLength(2);
        const reviewed = await settle(doc[0].ticket.key, ["review"]);
        expect(reviewed).toMatchObject({ state: "review", attempts: 1, agentName: "Queue worker" });
        await settle(doc[1].ticket.key, ["review"]);
        const runs = (await rpc("runs.list", { agentId: agent.id })).body.result.sort((a: any, b: any) => a.startedAt.localeCompare(b.startedAt));
        expect(runs).toHaveLength(2);
        expect(runs[1].startedAt >= runs[0].finishedAt).toBe(true);
        expect((await rpc("work.complete", { itemId: reviewed.id })).body.result.state).toBe("done");

        const detail = (await rpc("work.get", { itemId: reviewed.ticket.key })).body.result;
        expect(detail.attempts).toHaveLength(1);
        expect(detail.attempts[0].source).toMatchObject({ kind: "work", workItemId: reviewed.id });
        expect(detail.rule.name).toBe("Docs");
    });

    it("stops for approval, retries transient failures, and supports manual control", async () => {
        const agents = (await rpc("agents.list")).body.result;
        const agent = agents.find((a: any) => a.name === "Queue worker");

        // A new ticket whose label makes the mock agent push a branch → needs a person.
        const filed = (await rpc("mockjira.create_issue", { summary: "Cut release 9.9", project: "REL", labels: ["foreman", "mock:needs-approval"] })).body.result;
        await rpc("work.sync");
        const inbox = (await rpc("work.get", { itemId: filed.key })).body.result.item;
        expect(inbox.state).toBe("inbox");
        await rpc("work.assign", { itemId: inbox.id, agentId: agent.id });
        const waiting = await settle(filed.key, ["needs_you"]);
        expect(waiting.pendingApproval.summary).toContain("git push");
        await rpc("approvals.decide", { approvalId: waiting.pendingApproval.id, decision: "approve" });
        expect((await settle(filed.key, ["done", "review"])).state).toBe("done");

        // Flaky: the first attempt fails with a transient error and is retried automatically.
        const flaky = (await rpc("mockjira.create_issue", { summary: "Sync orders", project: "REL", labels: ["foreman", "mock:flaky"] })).body.result;
        const added = (await rpc("work.add", { keys: [flaky.key, "NOPE-1"] })).body.result;
        expect(added.notFound).toEqual(["NOPE-1"]);
        await rpc("work.assign", { itemId: added.added[0].id, agentId: agent.id });
        const failed = await settle(flaky.key, ["failed"]);
        expect(failed.attempts).toBe(2);
        expect(failed.note).toMatch(/ECONNRESET/);

        // Manual control: hold keeps a queued item from starting; skip and reorder work.
        const held = (await rpc("mockjira.create_issue", { summary: "Hold me", project: "REL" })).body.result;
        const item = (await rpc("work.add", { keys: [held.key] })).body.result.added[0];
        await rpc("work.hold", { itemId: item.id });
        await rpc("work.assign", { itemId: item.id, agentId: agent.id });
        await rpc("work.hold", { itemId: item.id, held: true });
        expect((await rpc("work.rank", { itemId: item.id, position: "top" })).status).toBe(200);
        expect((await rpc("work.skip", { itemId: item.id, reason: "not ours" })).body.result).toMatchObject({ state: "skipped", note: "not ours" });
        expect((await rpc("work.assign", { itemId: "wrk_nope", agentId: agent.id })).status).toBe(404);
    });

    it("serves the mock ticket page", async () => {
        const res = await fetch(`${base}/mock/jira/browse/PAY-181`);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("Partial refund");
    });
});

describe("notifications", () => {
    const call = async (name: string, input: unknown = {}) => {
        const res = await rpc(name, input);
        if (res.status !== 200) throw new Error(`${name}: ${res.body.error}`);
        return res.body.result;
    };
    const cardText = (message: any) => JSON.stringify(message.payload.attachments[0].content);
    const waitFor = async <T>(fn: () => Promise<T | undefined | false>, ms = 4000): Promise<T> => {
        const until = Date.now() + ms;
        for (;;) {
            const value = await fn();
            if (value) return value;
            if (Date.now() > until) throw new Error("Timed out waiting");
            await new Promise((r) => setTimeout(r, 20));
        }
    };

    it("puts events in the inbox and sends matching ones to a channel as Teams cards", async () => {
        const preview = await call("channels.create", { name: "Preview", kind: "mock_teams" });
        expect(preview.address).toBe("Built-in preview");
        await call("notifyrules.create", { name: "Approvals only", events: ["approval_needed"], channelId: preview.id });

        const { agent } = await call("agents.create", { name: "Pusher", spec: { policy: { autonomy: "act" }, mock: { scenario: "needs-approval" } } });
        const run = await call("runs.start", { agentId: agent.id, prompt: "Ship it", waitSeconds: 10 });
        expect(run.status).toBe("waiting_approval");

        const [message] = await waitFor(async () => {
            const messages = await call("mockteams.messages", { channelId: preview.id });
            return messages.length ? messages : undefined;
        });
        expect(message.payload.attachments[0].contentType).toBe("application/vnd.microsoft.card.adaptive");
        expect(cardText(message)).toContain("Pusher needs your approval");
        expect(cardText(message)).toContain("git push");
        expect(cardText(message)).toContain(`/#/runs/${run.id}`);

        // A failed run reaches the inbox but not this channel, whose rule covers approvals only.
        await call("runs.cancel", { runId: run.id });
        await call("agents.update", { agentId: agent.id, spec: { mock: { scenario: "auto" } } });
        await call("runs.start", { agentId: agent.id, prompt: "Break [fail]", waitSeconds: 10 });
        const inbox = await call("notify.inbox");
        expect(inbox.entries.map((e: any) => e.kind)).toEqual(expect.arrayContaining(["approval_needed", "run_failed"]));
        expect(inbox.unread).toBeGreaterThan(0);
        expect(await call("mockteams.messages", { channelId: preview.id })).toHaveLength(1);
        expect((await call("notify.mark_read")).unread).toBe(0);
    });

    it("posts to a Teams webhook over HTTP, retries failures and logs every outcome", async () => {
        const teams = await call("channels.create", { name: "Real shape", kind: "teams", webhookUrl: `${base}/mock/teams/over-http` });
        expect(teams.address).not.toContain("over-http".slice(0, 4) + "-");
        const sent = await call("channels.test", { channelId: teams.id, kind: "ticket_failed" });
        expect(sent).toMatchObject({ status: "sent", attempts: 1 });
        expect(cardText((await call("mockteams.messages", { channelId: "over-http" }))[0])).toContain("PAY-184 failed");

        const broken = await call("channels.create", { name: "Broken", kind: "webhook", webhookUrl: `${base}/hooks/nope/nope` });
        const failed = await call("channels.test", { channelId: broken.id });
        expect(failed).toMatchObject({ status: "failed", attempts: 3 });
        expect(failed.error).toMatch(/404/);
        expect((await call("notify.log", { limit: 5 })).map((d: any) => d.status)).toEqual(expect.arrayContaining(["sent", "failed"]));

        // The posting address is a secret: masked when listed, redacted in the audit log.
        const listed = (await call("channels.list")).find((c: any) => c.id === teams.id);
        expect(JSON.stringify(listed)).not.toContain("over-http");
        const audit = (await call("audit.list", { limit: 20 })).find((a: any) => a.capability === "channels.create" && a.input.name === "Real shape");
        expect(audit.input.webhookUrl).toBe("•••");
        expect((await rpc("channels.create", { name: "No address", kind: "teams" })).status).toBe(400);
    });

    it("reports ticket outcomes, the digest and custom messages; validates the schedule", async () => {
        const all = await call("channels.create", { name: "Everything", kind: "mock_teams" });
        await call("notifyrules.create", { name: "All", channelId: all.id });
        const agents = await call("agents.list");
        const worker = agents.find((a: any) => a.name === "Queue worker");
        const filed = await call("mockjira.create_issue", { summary: "Notify me", project: "NTF" });
        const item = (await call("work.add", { keys: [filed.key] })).added[0];
        await call("work.assign", { itemId: item.id, agentId: worker.id });
        const texts = async () => (await call("mockteams.messages", { channelId: all.id })).map(cardText).join("\n");
        await waitFor(async () => (await texts()).includes(`${filed.key} is done`));

        await call("notify.send_digest");
        await call("notify.send", { title: "Deploy window opens at 14:00", severity: "warning" });
        await waitFor(async () => (await texts()).includes("Deploy window"));
        expect(await texts()).toMatch(/Last 24 hours: \d+ done/);

        expect((await rpc("notify.configure", { digestEnabled: true, digestCron: "not a cron" })).status).toBe(400);
        const settings = await call("notify.configure", { digestEnabled: true, digestCron: "0 8 * * 1-5", digestTimezone: "Europe/Helsinki" });
        expect(settings.digestEnabled).toBe(true);
        expect((await call("notify.settings")).nextDigestAt).toBeTruthy();
        expect((await call("notify.preview", { kind: "digest" })).card.type).toBe("AdaptiveCard");
    });
});

describe("secrets, real Jira sign-in and write-back", () => {
    const call = async (name: string, input: unknown = {}) => {
        const res = await rpc(name, input);
        if (res.status !== 200) throw new Error(`${name} → ${res.status}: ${res.body.error}`);
        return res.body.result;
    };
    const waitFor = async (check: () => Promise<boolean> | boolean, ms = 8000) => {
        const until = Date.now() + ms;
        while (!(await check())) {
            if (Date.now() > until) throw new Error("timed out waiting");
            await new Promise((r) => setTimeout(r, 20));
        }
    };
    const settle = async (key: string, states: string[]) => {
        let item: any;
        await waitFor(async () => states.includes((item = (await call("work.get", { itemId: key })).item).state));
        return item;
    };
    const issue = (key: string) => foreman.mockJira.get(key)!;
    const comments = (key: string) => issue(key).fields.comment.comments.map((c) => c.body).join("\n---\n");
    const TOKEN_VALUE = "jira-tok-8f3a1c9d77";

    it("stores secrets write-only, encrypted, and keeps them out of the audit log and traces", async () => {
        const stored = await call("secrets.set", { name: "jira-token", secretValue: TOKEN_VALUE, description: "Jira API token" });
        expect(JSON.stringify(stored)).not.toContain(TOKEN_VALUE);
        const listed = await call("secrets.list");
        expect(listed.secrets.map((s: any) => s.name)).toEqual(["jira-token"]);
        expect(JSON.stringify(listed)).not.toContain(TOKEN_VALUE);
        expect((foreman.store.db.prepare("SELECT sealed FROM secrets WHERE name = 'jira-token'").get() as any).sealed).toMatch(/^enc:v1:/);
        expect(JSON.stringify(await call("audit.list", { limit: 20 }))).not.toContain(TOKEN_VALUE);
        expect((await rpc("secrets.set", { name: "bad name!", secretValue: "x" })).status).toBe(400);

        // A value that reaches a run (here through the prompt) is scrubbed from what is recorded.
        const agent = (await call("agents.create", { name: "Leaky", spec: { mock: { scenario: "auto" } } })).agent;
        const run = await call("runs.start", { agentId: agent.id, prompt: `Use ${TOKEN_VALUE} to sign in`, wait: true });
        const events = JSON.stringify(await call("runs.events", { runId: run.id }));
        expect(events).not.toContain(TOKEN_VALUE);
        expect(events).toContain("«secret:jira-token»");

        // Channel addresses are sealed at rest too.
        const channel = await call("channels.create", { name: "Sealed", kind: "webhook", webhookUrl: "https://example.test/hook/abcdef123456" });
        expect((foreman.store.db.prepare("SELECT webhook_url FROM channels WHERE id = ?").get(channel.id) as any).webhook_url).toMatch(/^enc:v1:/);
        await call("channels.delete", { channelId: channel.id });
    });

    it("signs in to Jira with a stored token, as Cloud and as Data Center", async () => {
        foreman.mockJira.requiredAuth = `Bearer ${TOKEN_VALUE}`;
        expect((await call("jira.test")).ok).toBe(false);
        expect((await rpc("work.sync")).body.error).toMatch(/401/);

        expect((await rpc("jira.configure", { auth: { type: "bearer", secretName: "missing" } })).status).toBe(400);
        expect((await rpc("jira.configure", { auth: { type: "basic", secretName: "jira-token" } })).status).toBe(400);
        const configured = await call("jira.configure", { flavor: "datacenter", auth: { type: "bearer", secretName: "jira-token" } });
        expect(JSON.stringify(configured)).not.toContain(TOKEN_VALUE);
        expect(await call("jira.test")).toMatchObject({ ok: true, detail: "Connected as Mock Jira User" });
        // Data Center: REST v2 with startAt paging.
        expect((await call("work.sync")).fetched).toBeGreaterThan(10);

        foreman.mockJira.requiredAuth = `Basic ${Buffer.from(`bot@example.test:${TOKEN_VALUE}`).toString("base64")}`;
        await call("jira.configure", { flavor: "cloud", auth: { type: "basic", email: "bot@example.test" } });
        expect((await call("jira.test")).ok).toBe(true);
        expect((await call("secrets.list")).secrets[0].usedBy).toEqual(["Jira connection"]);
    });

    it("writes progress back to the ticket and lets an agent ask a question", async () => {
        await call("jira.configure", { writeBack: { enabled: true, statusStarted: "In Progress", statusReview: "In Review", statusDone: "Done" } });
        const agent = (await call("agents.create", { name: "Asker", spec: { policy: { autonomy: "act" }, mock: { scenario: "asks-question" } } })).agent;
        const filed = await call("mockjira.create_issue", { summary: "Refund totals differ", project: "ASK" });
        const added = (await call("work.add", { keys: [filed.key] })).added[0];
        await call("work.assign", { itemId: added.id, agentId: agent.id });

        const waiting = await settle(filed.key, ["needs_you"]);
        expect(waiting.note).toMatch(/^Question: .*rounding|^Question: .*round/);
        expect(waiting.pendingApproval.kind).toBe("question");
        await waitFor(() => /needs information/.test(comments(filed.key)));
        expect(comments(filed.key)).toMatch(/Asker started on this ticket/);
        expect(issue(filed.key).fields.status.name).toBe("In Progress");
        expect((await call("notify.inbox", { limit: 50 })).entries.some((n: any) => n.kind === "question_asked")).toBe(true);

        // A question cannot be "approved" without an answer.
        expect((await rpc("approvals.decide", { approvalId: waiting.pendingApproval.id, decision: "approve" })).status).toBe(400);
        await call("work.answer", { itemId: filed.key, answer: "half-even, as finance does" });
        const done = await settle(filed.key, ["done"]);
        const run = (await call("runs.get", { runId: done.runId })).run;
        expect(run.output).toContain("half-even, as finance does");
        const steps = (await call("runs.timeline", { runId: done.runId })).steps;
        expect(steps.find((s: any) => s.title.startsWith("Question:")).detail).toBe("Answer: half-even, as finance does");
        await waitFor(() => issue(filed.key).fields.status.name === "Done");
        expect(comments(filed.key)).toMatch(/Asker finished this ticket/);
        expect((await call("work.get", { itemId: filed.key })).item.ticket.status).toBe("Done");
        expect((await call("jira.settings")).recentWriteBacks.some((w: any) => w.key === filed.key && w.action === "status" && w.ok)).toBe(true);
    });

    it("gives agents Jira tools that obey their guardrails", async () => {
        const spec = { tools: ["jira_get_issue", "jira_add_comment", "jira_create_subtask", "jira_transition"], policy: { autonomy: "act", rules: [{ match: "jira_transition", action: "ask" }] }, mock: { scenario: "jira-updates" } };
        const agent = (await call("agents.create", { name: "Planner", spec })).agent;
        const filed = await call("mockjira.create_issue", { summary: "Split the rework", project: "PLN" });
        const added = (await call("work.add", { keys: [filed.key] })).added[0];
        await call("work.assign", { itemId: added.id, agentId: agent.id });

        // Reading, commenting and creating subtasks are allowed; the status change waits for a person.
        const waiting = await settle(filed.key, ["needs_you"]);
        expect(waiting.pendingApproval.summary).toContain(`${filed.key} → In Review`);
        expect(foreman.mockJira.subtasks(filed.key)).toHaveLength(2);
        expect(comments(filed.key)).toMatch(/Plan: two subtasks/);
        await call("approvals.decide", { approvalId: waiting.pendingApproval.id, decision: "deny", reason: "leave the status to us" });
        const done = await settle(filed.key, ["done"]);
        const steps = (await call("runs.timeline", { runId: done.runId })).steps;
        expect(steps.find((s: any) => s.title === "jira_transition")).toMatchObject({ status: "error", detail: expect.stringContaining("Permission denied") });
        expect(steps.find((s: any) => s.title === "jira_get_issue").detail).toContain("Split the rework");

        // An agent without the Jira tools switched on cannot use them.
        const bare = (await call("agents.create", { name: "No Jira", spec: { policy: { autonomy: "full" }, mock: { scenario: "jira-updates" } } })).agent;
        const run = await call("runs.start", { agentId: bare.id, prompt: `Plan ${filed.key}`, wait: true });
        const refused = (await call("runs.timeline", { runId: run.id })).steps.filter((s: any) => s.kind === "tool");
        expect(refused.every((s: any) => s.status === "error" && /not switched on/.test(s.detail))).toBe(true);
        expect(foreman.mockJira.subtasks(filed.key)).toHaveLength(2);

        const page = await (await fetch(`${base}/mock/jira/browse/${filed.key}`)).text();
        expect(page).toContain("Subtasks");
        expect((await call("system.agent_tools")).map((t: any) => t.name)).toContain("ask_for_info");

        // Leave the shared server as the other suites expect it.
        foreman.mockJira.requiredAuth = null;
        await call("jira.configure", { auth: { type: "none" }, writeBack: { enabled: false } });
        await foreman.work.settled();
    });
});

describe("batches and flow", () => {
    const call = async (name: string, input: unknown = {}) => {
        const res = await rpc(name, input);
        if (res.status !== 200) throw new Error(`${name} → ${res.status}: ${res.body.error}`);
        return res.body.result;
    };
    const waitFor = async (check: () => Promise<boolean> | boolean, ms = 15000) => {
        const until = Date.now() + ms;
        while (!(await check())) {
            if (Date.now() > until) throw new Error("timed out waiting");
            await new Promise((r) => setTimeout(r, 25));
        }
    };

    it("tracks a 40-ticket batch to the end and says so once", async () => {
        await call("jira.configure", { wipPerAgent: 4 });
        const agent = (await call("agents.create", { name: "Batch worker", spec: { policy: { autonomy: "act" }, mock: { scenario: "happy" } } })).agent;
        for (let i = 1; i <= 39; i++) foreman.mockJira.create({ project: "BAT", summary: `Batch ticket ${i}`, labels: [] });
        // One ticket fails for good, so the summary has something to report.
        const bad = foreman.mockJira.create({ project: "BAT", summary: "Batch ticket that fails", labels: ["mock:over-budget"] });

        expect((await rpc("batches.create", { name: "Empty" })).status).toBe(400);
        const created = await call("batches.create", { name: "Forty", jql: "project = BAT", agentId: agent.id });
        expect(created.ticketsAdded).toBe(40);
        expect(created.batch.progress.total).toBe(40);
        expect(await call("work.list", { batchId: created.batch.id })).toHaveLength(40);

        let batch: any;
        await waitFor(async () => (batch = (await call("batches.get", { batchId: created.batch.id })).batch).state === "complete");
        expect(batch.progress).toMatchObject({ total: 40, done: 39, failed: 1, queued: 0, working: 0, waiting: 0 });
        expect(batch.progress.credits).toBeGreaterThan(0);
        expect(batch.completedAt).toBeTruthy();
        const summaries = () => call("notify.inbox", { limit: 500 }).then((inbox: any) => inbox.entries.filter((n: any) => n.kind === "batch_done" && n.title.includes("Forty")));
        expect(await summaries()).toHaveLength(1);
        expect((await summaries())[0].title).toContain("39 of 40 done, 1 failed");

        // Retrying the failure reopens the batch; a new ticket joins on refresh.
        expect((await call("batches.retry_failed", { batchId: batch.id })).retried).toBe(1);
        foreman.mockJira.create({ project: "BAT", summary: "A late arrival", labels: [] });
        expect((await call("batches.refresh", { batchId: batch.id })).ticketsAdded).toBe(1);
        await waitFor(async () => (batch = (await call("batches.get", { batchId: batch.id })).batch).state === "complete");
        expect(batch.progress).toMatchObject({ total: 41, done: 40, failed: 1 });
        expect((await call("work.get", { itemId: bad.key })).item.batches[0].name).toBe("Forty");

        expect((await call("batches.delete", { batchId: batch.id })).deleted).toBe(true);
        expect((await rpc("batches.get", { batchId: batch.id })).status).toBe(404);
        expect((await call("work.get", { itemId: bad.key })).item.state).toBe("failed");
    });

    it("reports flow metrics and the agent timeline", async () => {
        const flow = await call("work.flow", { days: 7, hours: 1 });
        expect(flow.done).toBeGreaterThanOrEqual(40);
        expect(flow.throughput.at(-1).done).toBeGreaterThanOrEqual(40);
        expect(flow.throughput.length).toBeGreaterThanOrEqual(7);
        expect(flow.cycle.medianMs).toBeGreaterThanOrEqual(0);
        expect(flow.queueDepth).toHaveLength(49);
        const worker = flow.perAgent.find((a: any) => a.agentName === "Batch worker");
        expect(worker).toMatchObject({ failed: 1, wipLimit: 4 });
        expect(worker.done).toBeGreaterThanOrEqual(40);
        expect(worker.creditsPerTicket).toBeGreaterThan(0);
        expect(flow.neededPersonRate).toBeGreaterThan(0);
        expect(flow.cost.perTicket).toBeGreaterThan(0);

        const timeline = await call("work.timeline", { hours: 1 });
        const lane = timeline.lanes.find((l: any) => l.agentName === "Batch worker");
        expect(lane.runs.length).toBeGreaterThanOrEqual(41);
        expect(lane.runs[0]).toMatchObject({ kind: "work", key: expect.stringMatching(/^BAT-/) });
        const asker = timeline.lanes.find((l: any) => l.agentName === "Asker");
        expect(asker.runs[0].waits).toHaveLength(1);
    });
});

describe("webhook intake and your own model key", () => {
    const call = async (name: string, input: unknown = {}) => {
        const res = await rpc(name, input);
        if (res.status !== 200) throw new Error(`${name} → ${res.status}: ${res.body.error}`);
        return res.body.result;
    };
    const waitFor = async (check: () => Promise<boolean> | boolean, ms = 15000) => {
        const until = Date.now() + ms;
        while (!(await check())) {
            if (Date.now() > until) throw new Error("timed out waiting");
            await new Promise((r) => setTimeout(r, 25));
        }
    };

    it("picks a ticket up the moment Jira's webhook fires", async () => {
        // Polling is effectively off (an hour), so only the webhook can bring the ticket in.
        await call("jira.configure", { baseUrl: `${base}/mock/jira`, enabled: true, pollSeconds: 3600, jql: "labels = foreman AND status != Done" });
        const hook = await call("jira.webhook");
        const url = hook.url.replace("http://test", base);
        expect((await fetch(url.slice(0, -4) + "nope", { method: "POST" })).status).toBe(404);

        const filed = await call("mockjira.create_issue", { summary: "Arrives by webhook", project: "HOOK" });
        expect((await rpc("work.get", { itemId: filed.key })).status).toBe(404);
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ webhookEvent: "jira:issue_created", issue: { key: "EVIL-1" } }) });
        expect(res.status).toBe(202);
        await waitFor(async () => (await rpc("work.get", { itemId: filed.key })).status === 200);
        // The body named a ticket outside the filter; it is ignored.
        expect((await rpc("work.get", { itemId: "EVIL-1" })).status).toBe(404);
        expect((await call("jira.webhook")).received).toBeGreaterThanOrEqual(1);

        // The mock Jira can call the webhook itself, as a real site would.
        expect((await call("mockjira.webhooks", { enabled: true })).enabled).toBe(true);
        foreman.mockJira.webhookUrl = url; // the test server is not reachable at its configured public address
        const second = await call("mockjira.create_issue", { summary: "Arrives on its own", project: "HOOK" });
        await waitFor(async () => (await rpc("work.get", { itemId: second.key })).status === 200);

        // A new address replaces the old one.
        const rotated = await call("jira.rotate_webhook");
        expect(rotated.url).not.toBe(hook.url);
        expect((await fetch(url, { method: "POST" })).status).toBe(404);
        await call("mockjira.webhooks", { enabled: false });
        await call("jira.configure", { enabled: false });
    }, 30_000);

    it("runs the real Copilot runtime on a model endpoint of your own, behind the guardrails", async () => {
        const spec = { runtime: "copilot", model: "gpt-4o", provider: { type: "openai", baseUrl: `${base}/mock/model/v1` }, tools: ["jira_get_issue", "jira_add_comment"], policy: { autonomy: "act", rules: [{ match: "jira_add_comment", action: "deny" }] } };
        await call("jira.configure", { baseUrl: `${base}/mock/jira` });
        expect((await rpc("agents.create", { name: "No model named", spec: { ...spec, model: "auto" } })).status).toBe(400);
        const agent = (await call("agents.create", { name: "Own key", spec })).agent;
        const run = await call("runs.start", { agentId: agent.id, prompt: "Look at PAY-181 and note what you find.", waitSeconds: 90 });
        expect(run.error).toBeNull();
        expect(run.status).toBe("succeeded");
        expect(run.output).toContain("Mock model finished");
        expect(run.usage.modelCalls).toBeGreaterThanOrEqual(2);

        const steps = (await call("runs.timeline", { runId: run.id })).steps;
        // The runtime's own GitHub MCP server would act as this machine's GitHub user with no guardrail.
        expect(steps.some((s: any) => s.kind === "tool" && /github/i.test(s.title))).toBe(false);
        // The read was allowed and really reached (mock) Jira; the comment was stopped by the guardrail.
        expect(steps.find((s: any) => s.kind === "tool" && s.title === "jira_get_issue")).toMatchObject({ status: "ok", detail: expect.stringContaining("Partial refund") });
        expect(steps.find((s: any) => s.kind === "tool" && s.title === "jira_add_comment").status).toBe("error");
        expect(steps.some((s: any) => s.kind === "policy" && /Denied/.test(s.title))).toBe(true);
        expect(foreman.mockJira.get("PAY-181")!.fields.comment.comments).toHaveLength(0);
    }, 120_000);

    it("puts an agent's own MCP server behind the guardrails on the real Copilot runtime", async () => {
        // Foreman's own MCP endpoint stands in for a user's MCP server.
        await call("secrets.set", { name: "own-mcp-token", secretValue: TOKEN });
        const spec = {
            runtime: "copilot",
            model: "gpt-4o",
            provider: { type: "openai", baseUrl: `${base}/mock/model/v1` },
            tools: [],
            mcpServers: { foreman: { type: "http", url: `${base}/mcp`, headers: { Authorization: "Bearer {{secret:own-mcp-token}}" }, tools: ["setup_status", "agents_list"] } },
            policy: { autonomy: "act", rules: [{ match: "mcp:foreman-agents_list", action: "deny" }] },
        };
        const agent = (await call("agents.create", { name: "Own MCP server", spec })).agent;
        const run = await call("runs.start", { agentId: agent.id, prompt: "Check the setup.", waitSeconds: 90 });
        expect(run.error).toBeNull();
        expect(run.status).toBe("succeeded");

        const steps = (await call("runs.timeline", { runId: run.id })).steps;
        // The runtime asks before a read-only MCP tool too, and names it `<server>-<tool>` once, so the rule matches.
        expect(steps.find((s: any) => s.kind === "tool" && s.title === "foreman · setup_status")).toMatchObject({ status: "ok" });
        expect(steps.find((s: any) => s.kind === "tool" && s.title === "foreman · agents_list").status).toBe("error");
        expect(steps.find((s: any) => s.kind === "policy" && /Denied/.test(s.title))).toBeTruthy();
        expect(JSON.stringify(steps)).not.toContain(TOKEN);
        await call("agents.archive", { agentId: agent.id });
        await call("secrets.delete", { name: "own-mcp-token" });
    }, 120_000);
});

describe("Teams through Power Automate", () => {
    const call = async (name: string, input: unknown = {}) => {
        const res = await rpc(name, input);
        if (res.status !== 200) throw new Error(`${name} → ${res.status}: ${res.body.error}`);
        return res.body.result;
    };
    const waitFor = async <T>(fn: () => Promise<T | undefined | false>, ms = 8000): Promise<T> => {
        const until = Date.now() + ms;
        for (;;) {
            const value = await fn();
            if (value) return value;
            if (Date.now() > until) throw new Error("timed out waiting");
            await new Promise((r) => setTimeout(r, 25));
        }
    };
    const card = (message: any) => message.payload.attachments[0].content;
    const posted = (channel: string, text: string) => waitFor(async () => (await call("mockteams.messages", { channelId: channel })).find((m: any) => m.via === "flow" && JSON.stringify(m.payload).includes(text)));
    let flow: any;
    let channel: any;

    it("posts cards through a flow, and a wrong address fails with a reason", async () => {
        flow = await call("mockflows.create", { name: "Notify and ask", kind: "teams", channel: "Payments flow" });
        channel = await call("channels.create", { name: "Payments (flow)", kind: "teams_flow", webhookUrl: flow.webhookUrl });
        expect(channel.address).not.toContain("sig=");
        expect(await call("channels.test", { channelId: channel.id, kind: "ticket_failed" })).toMatchObject({ status: "sent" });
        expect(card(await posted("Payments flow", "PAY-184 failed")).actions.every((a: any) => a.type === "Action.OpenUrl")).toBe(true);

        const wrong = await call("channels.create", { name: "Wrong signature", kind: "teams_flow", webhookUrl: flow.webhookUrl.replace(/sig=\w+/, "sig=nope") });
        const failed = await call("channels.test", { channelId: wrong.id });
        expect(failed).toMatchObject({ status: "failed" });
        expect(failed.error).toMatch(/answered 401/);
        await call("channels.delete", { channelId: wrong.id });

        // The same flow over HTTP, as a person or another tool would reach it.
        const overHttp = await fetch(flow.webhookUrl.replace("http://test", base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ foreman: 1, mode: "notify", card: { type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", text: "Over HTTP" }], actions: [] } }) });
        expect(overHttp.status).toBe(202);
        expect(await posted("Payments flow", "Over HTTP")).toBeTruthy();
    });

    it("signs in with Entra for a flow that lets only named users in", async () => {
        const strict = await call("mockflows.create", { name: "Entra only", kind: "teams", channel: "Strict flow", entra: true });
        const plain = await call("channels.create", { name: "Strict, no sign-in", kind: "teams_flow", webhookUrl: strict.webhookUrl });
        expect((await call("channels.test", { channelId: plain.id })).error).toMatch(/401.*Entra/);
        await call("channels.update", { channelId: plain.id, entra: true });
        expect(await call("channels.test", { channelId: plain.id })).toMatchObject({ status: "sent" });
        expect((await rpc("flows.configure", { secretName: "no-such-secret" })).status).toBe(400);
        await call("channels.delete", { channelId: plain.id });
    });

    it("approves, denies and answers from Teams, as the Teams user, with Foreman asking the flow for the answer", async () => {
        await call("notifyrules.create", { name: "Decide in Teams", events: ["approval_needed", "question_asked"], channelId: channel.id });
        const pusher = (await call("agents.create", { name: "Flow pusher", spec: { policy: { autonomy: "act" }, mock: { scenario: "needs-approval" } } })).agent;

        // Someone who is not on the approver list is turned away; the approval keeps waiting.
        await call("flows.configure", { approvers: ["11111111-2222-3333-4444-555555555555"] });
        const first = await call("runs.start", { agentId: pusher.id, prompt: "Ship it", waitSeconds: 10 });
        expect(first.status).toBe("waiting_approval");
        const message = await posted("Payments flow", "Flow pusher needs your approval");
        expect(card(message).actions.map((a: any) => a.title)).toEqual(["Approve", "Deny", "Open in Foreman"]);
        await call("mockteams.respond", { messageId: message.id, action: "approve" });
        await posted("Payments flow", "Mock Approver cannot decide this from Teams");
        const [stillPending] = await call("approvals.list", { runId: first.id });
        expect(stillPending.status).toBe("pending");
        expect((await rpc("mockteams.respond", { messageId: message.id, action: "deny" })).status).toBe(409);
        await call("approvals.decide", { approvalId: stillPending.id, decision: "deny" });
        await call("flows.configure", { approvers: [] });

        const second = await call("runs.start", { agentId: pusher.id, prompt: "Ship it again", waitSeconds: 10 });
        const [pending] = await call("approvals.list", { runId: second.id, status: "pending" });
        const next = await waitFor(async () => (await call("mockteams.messages", { channelId: "Payments flow" })).find((m: any) => m.ask && !m.ask.answered));
        await call("mockteams.respond", { messageId: next.id, action: "approve", userName: "Megan Bowen" });
        await waitFor(async () => (await call("runs.get", { runId: second.id })).run.status === "succeeded");
        const [decided] = await call("approvals.list", { runId: second.id, status: "approved" });
        expect(decided.id).toBe(pending.id);
        expect(decided.decidedBy).toMatch(/^teams:Megan Bowen · /);
        expect((await call("audit.list", { limit: 50 })).some((e: any) => e.capability === "approvals.decide" && e.actor.startsWith("teams:Megan Bowen"))).toBe(true);
        expect((await call("flows.status")).asks.find((a: any) => a.approvalId === pending.id).state).toBe("decided");

        // Decided in Foreman first: Foreman stops checking the flow and says so in Teams; a late press changes nothing.
        const third = await call("runs.start", { agentId: pusher.id, prompt: "And once more", waitSeconds: 10 });
        const [other] = await call("approvals.list", { runId: third.id, status: "pending" });
        const late = await waitFor(async () => (await call("mockteams.messages", { channelId: "Payments flow" })).find((m: any) => m.ask && !m.ask.answered));
        await call("approvals.decide", { approvalId: other.id, decision: "deny" });
        await posted("Payments flow", "Denied by someone in Foreman");
        expect((await call("flows.status")).asks.find((a: any) => a.approvalId === other.id).state).toBe("settled");
        await call("mockteams.respond", { messageId: late.id, action: "approve", userName: "Megan Bowen" });
        await new Promise((r) => setTimeout(r, 200));
        expect(await call("approvals.list", { runId: third.id, status: "denied" })).toHaveLength(1);

        // A question gets an answer box; the answer reaches the waiting agent.
        const asker = (await call("agents.create", { name: "Flow asker", spec: { policy: { autonomy: "act" }, mock: { scenario: "asks-question" } } })).agent;
        const asked = await call("runs.start", { agentId: asker.id, prompt: "Settle the rounding rule", waitSeconds: 10 });
        expect(asked.status).toBe("waiting_approval");
        const question = await posted("Payments flow", "Flow asker has a question");
        expect(card(question).body.some((el: any) => el.type === "Input.Text")).toBe(true);
        expect((await rpc("mockteams.respond", { messageId: question.id, action: "answer", answer: "  " })).status).toBe(409);
        await call("mockteams.respond", { messageId: question.id, action: "answer", answer: "half-even", userName: "Megan Bowen" });
        const answered = await waitFor(async () => {
            const r = (await call("runs.get", { runId: asked.id })).run;
            return r.status === "succeeded" ? r : undefined;
        });
        expect(answered.output).toContain("half-even");
        await call("channels.delete", { channelId: channel.id });
    });

    it("lets agents call flows as tools, behind their guardrails", async () => {
        const planner = await call("mockflows.create", { name: "Planner task", kind: "action", reply: { taskId: "PT-1", status: "created" } });
        await call("secrets.set", { name: "planner-flow-url", secretValue: planner.webhookUrl });
        expect((await rpc("connections.create", { name: "Bad inputs", preset: "power-automate", values: { url: "planner-flow-url", inputs: "1bad" } })).status).toBe(400);
        const conn = await call("connections.create", { name: "Planner", preset: "power-automate", values: { url: "planner-flow-url", inputs: "title, plan, due?", summary: "Create Planner task “{{title}}” in {{plan}}" } });
        expect(conn.toolName).toBe("flow_planner");
        expect(conn.secrets).toContain("planner-flow-url");
        expect(await call("connections.test", { connectionId: conn.id })).toMatchObject({ ok: true });
        expect(planner.webhookUrl).not.toContain("PT-1");

        const agent = (await call("agents.create", { name: "Planner helper", spec: { connections: [conn.id] } })).agent;
        const run = await call("runs.start", { agentId: agent.id, prompt: "Plan the cutover", waitSeconds: 10 });
        expect(run.status).toBe("waiting_approval");
        const [approval] = await call("approvals.list", { runId: run.id });
        expect(approval.summary).toContain("Create Planner task “Simulated title” in Simulated plan");
        await call("approvals.decide", { approvalId: approval.id, decision: "approve" });
        await waitFor(async () => (await call("runs.get", { runId: run.id })).run.status === "succeeded");
        const steps = (await call("runs.timeline", { runId: run.id })).steps;
        expect(JSON.stringify(steps)).toContain("PT-1");
        expect(JSON.stringify(steps)).not.toContain(planner.webhookUrl.split("sig=")[1]);
        expect((await call("mockflows.list")).find((f: any) => f.id === planner.id).calls[0].input).toMatchObject({ title: "Simulated title", plan: "Simulated plan" });

        // Destructive flows are refused until a rule names them, whatever the autonomy.
        const wipe = await call("connections.create", { name: "Wipe list", preset: "power-automate", values: { url: "planner-flow-url", destructive: true } });
        const wiper = (await call("agents.create", { name: "Wiper", spec: { connections: [wipe.id], policy: { autonomy: "act" } } })).agent;
        const wiped = await call("runs.start", { agentId: wiper.id, prompt: "Clean up", waitSeconds: 10 });
        const denied = (await call("runs.timeline", { runId: wiped.id })).steps.find((s: any) => s.kind === "policy" && /Denied/.test(s.title));
        expect(denied).toBeTruthy();

        // Posting to Teams: allowed by the connection's own rule; the card is Foreman's, with no buttons.
        const board = await call("mockflows.create", { name: "Post for agents", kind: "teams", channel: "Agent posts" });
        await call("secrets.set", { name: "post-flow-url", secretValue: board.webhookUrl });
        const post = await call("connections.create", { name: "Post to Teams", preset: "teams-post", values: { url: "post-flow-url" } });
        expect(await call("connections.test", { connectionId: post.id })).toMatchObject({ ok: true });
        const poster = (await call("agents.create", { name: "Poster", spec: { connections: [post.id] } })).agent;
        const done = await call("runs.start", { agentId: poster.id, prompt: "Announce the change window", waitSeconds: 10 });
        expect(done.status).toBe("succeeded");
        const message = await waitFor(async () => (await call("mockteams.messages", { channelId: "Agent posts" })).find((m: any) => JSON.stringify(m.payload).includes("Simulated update")));
        expect(card(message).actions.some((a: any) => a.type === "Action.Submit")).toBe(false);
        for (const id of [agent.id, wiper.id, poster.id]) await call("agents.archive", { agentId: id });
        for (const id of [conn.id, wipe.id, post.id]) await call("connections.delete", { connectionId: id, force: true });
    });
});

describe("getting started", () => {
    const call = async (name: string, input: unknown = {}) => {
        const res = await rpc(name, input);
        if (res.status !== 200) throw new Error(`${name} → ${res.status}: ${res.body.error}`);
        return res.body.result;
    };
    const waitFor = async <T>(fn: () => Promise<T | undefined | false>, ms = 8000): Promise<T> => {
        const until = Date.now() + ms;
        for (;;) {
            const value = await fn();
            if (value) return value;
            if (Date.now() > until) throw new Error("timed out waiting");
            await new Promise((r) => setTimeout(r, 25));
        }
    };

    it("runs a template agent against the practice Jira, asking before it comments", async () => {
        const previous = await call("jira.settings");
        // The test server's own address stands in for the practice Jira, which is served over HTTP.
        await call("jira.configure", { baseUrl: `${base}/mock/jira` });
        const template = (await call("agents.templates")).find((t: any) => t.id === "ticket-summary");
        const { agent } = await call("agents.create", { name: "Summary from template", spec: template.spec });
        const issue = foreman.mockJira.list().find((i) => i.fields.status.name !== "Done" && !i.fields.parent)!;
        const before = issue.fields.comment.comments.length;

        const run = await call("runs.start", { agentId: agent.id, prompt: `Work on Jira ticket ${issue.key}: ${issue.fields.summary}`, waitSeconds: 10 });
        expect(run.status).toBe("waiting_approval");
        const [approval] = await call("approvals.list", { runId: run.id });
        expect(approval.summary).toContain(`Jira: comment — ${issue.key}`);
        expect(foreman.mockJira.get(issue.key)!.fields.comment.comments.length).toBe(before);
        await call("approvals.decide", { approvalId: approval.id, decision: "approve" });
        expect((await call("runs.wait", { runId: run.id, timeoutSeconds: 10 })).status).toBe("succeeded");
        expect(foreman.mockJira.get(issue.key)!.fields.comment.comments.length).toBe(before + 1);

        await call("jira.configure", { baseUrl: previous.baseUrl.includes("/mock/jira") ? "" : previous.baseUrl });
    });

    it("loads and removes sample data over MCP, and counts the MCP client as connected", async () => {
        const status = await tool("setup_status");
        expect(status.steps.find((s: any) => s.id === "mcp").done).toBe(true);
        const loaded = await tool("samples_load");
        expect(loaded.agents).toBe(9);
        const names = (await tool("agents_list")).map((a: any) => a.name);
        expect(names).toEqual(expect.arrayContaining(["Bug triage", "Model-backed reader"]));
        expect((await tool("setup_status")).samples).toMatchObject({ agents: 9 });
        const removed = await tool("samples_remove");
        expect(removed.agents).toBe(9);
        await waitFor(async () => !(await tool("agents_list")).some((a: any) => a.name === "Model-backed reader"));
        expect((await tool("setup_status")).samples).toBeNull();
        expect((await call("audit.list", {})).some((a: any) => a.capability === "samples.remove" && a.actor === "mcp:test-client")).toBe(true);
    });
});

describe("connections", () => {
    it("sets up an MCP server once with a stored token, tests it and gives it to an agent, over MCP", async () => {
        // Foreman's own MCP endpoint is the MCP server under test: it needs the bearer token.
        await tool("secrets_set", { name: "self-mcp-token", secretValue: TOKEN });
        const connection = await tool("connections_create", { name: "Foreman itself", preset: "custom-mcp", values: { url: `${base}/mcp`, token: "self-mcp-token" } });
        expect(connection.mcp.headers.Authorization).toBe("Bearer {{secret:self-mcp-token}}");
        expect(connection.secrets).toEqual(["self-mcp-token"]);

        const test = await tool("connections_test", { connectionId: connection.id });
        expect(test.ok).toBe(true);
        expect(test.tools).toEqual(expect.arrayContaining(["connections_list", "runs_start"]));

        // Without the token the same server refuses, and the test says so instead of throwing.
        await tool("secrets_set", { name: "self-mcp-token", secretValue: "wrong" });
        const refused = await tool("connections_test", { connectionId: connection.id });
        expect(refused.ok).toBe(false);
        expect(JSON.stringify(refused)).not.toContain(TOKEN);

        expect((await tool("setup_status")).steps.find((s: any) => s.id === "tools").done).toBe(false);
        const { agent } = await tool("agents_create", { name: "Uses a connection", spec: { connections: [connection.id] } });
        expect((await tool("connections_list")).find((c: any) => c.id === connection.id).usedBy).toEqual([{ id: agent.id, name: "Uses a connection" }]);
        expect((await tool("setup_status")).steps.find((s: any) => s.id === "tools").done).toBe(true);

        await expect(tool("connections_delete", { connectionId: connection.id })).rejects.toThrow(/Used by Uses a connection/);
        await tool("connections_delete", { connectionId: connection.id, force: true });
        await tool("agents_archive", { agentId: agent.id });
        await tool("secrets_delete", { name: "self-mcp-token" });
    });
});

describe("Power Platform over HTTP", () => {
    const call = async (name: string, input: unknown = {}) => {
        const res = await rpc(name, input);
        if (res.status !== 200) throw new Error(`${name} → ${res.status}: ${res.body.error}`);
        return res.body.result;
    };

    it("signs in with stored client secrets and administers the practice tenant over HTTP", async () => {
        const { MOCK_PP_TENANT } = await import("@foreman/core");
        await call("secrets.set", { name: "pp-reader", secretValue: "reader-client-secret-value" });
        await call("secrets.set", { name: "pp-operator", secretValue: "operator-client-secret-value" });
        expect((await rpc("powerplatform.configure", { operator: { secretName: "nope" } })).status).toBe(400);
        // The test server's own address stands in for Microsoft's API and sign-in service.
        await call("powerplatform.configure", { apiUrl: `${base}/mock/powerplatform`, loginUrl: `${base}/mock/powerplatform/login`, tenantId: MOCK_PP_TENANT, reader: { clientId: "mock-reader", secretName: "pp-reader" }, operator: { clientId: "unknown-app", secretName: "pp-operator" } });
        const test = await call("powerplatform.test");
        expect(test.reader).toMatchObject({ ok: true });
        expect(test.operator.ok).toBe(false);
        expect(test.operator.detail).toMatch(/Sign-in for the operator connection was refused \(401\): invalid_client/);
        await call("powerplatform.configure", { operator: { clientId: "mock-operator" } });
        expect((await call("powerplatform.test")).operator.ok).toBe(true);
        expect((await call("secrets.list")).secrets.find((s: any) => s.name === "pp-reader").usedBy).toEqual(["Power Platform reader"]);

        const { environments } = await call("powerplatform.environments", { refresh: true });
        const hrDev = environments.find((e: any) => e.displayName === "HR Dev");
        expect(hrDev.url).toBe(`${base}/mock/powerplatform/dataverse/${hrDev.id}/`);

        const { agent } = await call("agents.create", {
            name: "Access over HTTP",
            spec: { tools: ["pp_env_users", "pp_access_grant"], powerPlatform: { connection: "operator" }, mock: { scenario: "pp-access-request" }, policy: { autonomy: "act", rules: [{ match: "pp_access_grant@role:Basic User", action: "allow" }, { match: "pp_access_grant", action: "ask" }] } },
        });
        const run = await call("runs.start", { agentId: agent.id, prompt: "User: carla.ruiz@contoso.test\nEnvironment: HR Dev\nRole: Delegate", waitSeconds: 10 });
        expect(run.status).toBe("waiting_approval");
        const [approval] = await call("approvals.list", { runId: run.id });
        await call("approvals.decide", { approvalId: approval.id, decision: "approve" });
        expect((await call("runs.wait", { runId: run.id, timeoutSeconds: 10 })).status).toBe("succeeded");
        expect(foreman.powerPlatform.mock.find("HR Dev")!.users.find((u) => u.domainname === "carla.ruiz@contoso.test")!.roles).toContain("Delegate");

        // Basic User is allowed by the rule, so this one does not wait for anybody.
        const basic = await call("runs.start", { agentId: agent.id, prompt: "User: ben.okafor@contoso.test\nEnvironment: HR Dev\nRole: Basic User", waitSeconds: 10 });
        expect(basic.status).toBe("succeeded");

        // The client secrets were sent to the sign-in service, and appear nowhere Foreman records.
        const recorded = JSON.stringify([await call("audit.list", {}), await call("runs.events", { runId: run.id, limit: 500 }), await call("powerplatform.settings")]);
        expect(recorded).not.toContain("reader-client-secret-value");
        expect(recorded).not.toContain("operator-client-secret-value");
        const { tools } = await mcp.listTools();
        expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["powerplatform_settings", "powerplatform_configure", "powerplatform_environments"]));

        await call("powerplatform.configure", { apiUrl: "", loginUrl: "", tenantId: "", reader: { clientId: "", secretName: "" }, operator: { clientId: "", secretName: "" } });
        expect((await call("powerplatform.settings")).usingPracticeTenant).toBe(true);
    });
});

describe("view-only access", () => {
    it("lets the view token look but not change anything, over HTTP and MCP", async () => {
        expect((await rpc("work.list", {}, VIEW_TOKEN)).status).toBe(200);
        const refused = await rpc("agents.create", { name: "Not allowed" }, VIEW_TOKEN);
        expect(refused.status).toBe(403);
        expect(refused.body).toMatchObject({ code: "forbidden" });
        expect(refused.body.error).toMatch(/view-only access/);
        expect((await rpc("system.whoami", {}, VIEW_TOKEN)).body.result).toMatchObject({ actor: "user:local", canEdit: false });
        expect((await rpc("system.whoami")).body.result.canEdit).toBe(true);

        const viewer = new Client({ name: "viewer", version: "1.0.0" });
        await viewer.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${VIEW_TOKEN}`, "x-foreman-client": "viewer" } } }));
        const { tools } = await viewer.listTools();
        expect(tools.length).toBe((await mcp.listTools()).tools.length);
        const denied = (await viewer.callTool({ name: "agents_create", arguments: { name: "Nope" } })) as any;
        expect(denied.isError).toBe(true);
        expect(denied.content[0].text).toMatch(/view-only access/);
        const listed = (await viewer.callTool({ name: "agents_list", arguments: {} })) as any;
        expect(listed.isError).toBeFalsy();
        await viewer.close();

        const audit = (await rpc("audit.list", { limit: 50 })).body.result as any[];
        expect(audit.find((a) => a.actor === "mcp:viewer" && a.capability === "agents.create")?.ok).toBe(false);
    });

    it("ignores sign-in headers unless the server is behind the platform's sign-in", async () => {
        const forged = Buffer.from(JSON.stringify({ claims: [{ typ: "roles", val: "Foreman.Editor" }] })).toString("base64");
        const res = await fetch(`${base}/api/rpc/agents.list`, { method: "POST", headers: { "content-type": "application/json", "x-ms-client-principal": forged, "x-ms-client-principal-name": "mallory" }, body: "{}" });
        expect(res.status).toBe(401);
    });

    it("answers the health probe without a token", async () => {
        const res = await fetch(`${base}/healthz`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
    });
});

describe("sign-in by the hosting platform (easyauth)", () => {
    const EDITOR = "Foreman.Editor";
    let host: string;
    let stop: () => Promise<void>;
    const principal = (name: string, roles: string[]) =>
        Buffer.from(JSON.stringify({ auth_typ: "aad", name_typ: "name", role_typ: "roles", claims: [{ typ: "preferred_username", val: name }, ...roles.map((val) => ({ typ: "roles", val }))] })).toString("base64");
    const as = async (name: string, roles: string[] | undefined, capability: string, input: unknown = {}) => {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (roles) Object.assign(headers, { "x-ms-client-principal": principal(name, roles), "x-ms-client-principal-name": name, "x-ms-client-principal-id": `oid-${name}` });
        const res = await fetch(`${host}/api/rpc/${capability}`, { method: "POST", headers, body: JSON.stringify(input) });
        return { status: res.status, body: (await res.json()) as any };
    };

    beforeAll(async () => {
        const built = await buildApp({ dataDir: "", baseUrl: "http://signed-in", memory: true, simulatedStepDelayMs: 0, auth: "easyauth", token: "mcp-edit", mocks: false });
        await built.app.listen({ host: "127.0.0.1", port: 0 });
        host = `http://127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
        stop = async () => {
            await built.app.close();
            await built.foreman.stop();
        };
    });
    afterAll(() => stop());

    it("maps Entra app roles to edit and view, and audits the person", async () => {
        const anonymous = await as("nobody", undefined, "agents.list");
        expect(anonymous.status).toBe(401);
        expect(anonymous.body.signIn).toBe("/.auth/login/aad");
        const roleless = await as("rita@contoso.com", [], "agents.list");
        expect(roleless.status).toBe(403);
        expect(roleless.body.error).toMatch(/no Foreman role/);

        const created = await as("ed@contoso.com", [EDITOR], "agents.create", { name: "By Ed" });
        expect(created.status).toBe(200);
        expect((await as("vi@contoso.com", ["Foreman.Viewer"], "agents.create", { name: "By Vi" })).status).toBe(403);
        expect((await as("vi@contoso.com", ["Foreman.Viewer"], "agents.list")).body.result.map((a: any) => a.name)).toEqual(["By Ed"]);

        const me = (await as("vi@contoso.com", ["Foreman.Viewer"], "system.whoami")).body.result;
        expect(me).toMatchObject({ name: "vi@contoso.com", canEdit: false, signOutUrl: "/.auth/logout", actor: "user:vi@contoso.com · oid-vi@contoso.com" });
        const audit = (await as("ed@contoso.com", [EDITOR], "audit.list")).body.result as any[];
        expect(audit.find((a) => a.capability === "agents.create" && a.ok)?.actor).toBe("user:ed@contoso.com · oid-ed@contoso.com");
    });

    it("still accepts the bearer token for MCP clients, and serves no mocks when they are off", async () => {
        const res = await fetch(`${host}/api/rpc/agents.list`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer mcp-edit" }, body: "{}" });
        expect(res.status).toBe(200);
        expect((await fetch(`${host}/mock/jira/rest/api/3/myself`)).status).toBe(404);
    });
});

describe("one Foreman per data folder", () => {
    it("waits while another Foreman holds the folder and takes over a lock left by a dead process", async () => {
        const dir = mkdtempSync(join(tmpdir(), "foreman-lock-"));
        const quiet = () => {};
        const first = await acquireInstanceLock(dir, quiet, quiet);
        let second: Awaited<ReturnType<typeof acquireInstanceLock>> | undefined;
        const pending = acquireInstanceLock(dir, quiet, quiet).then((l) => (second = l));
        await new Promise((r) => setTimeout(r, 300));
        expect(second).toBeUndefined();
        first.release();
        await pending;
        expect(second).toBeDefined();
        second!.release();
        expect(existsSync(join(dir, "foreman.lock"))).toBe(false);

        writeFileSync(join(dir, "foreman.lock"), JSON.stringify({ id: "gone", host: hostname(), pid: 2 ** 22 + 7, heartbeatAt: Date.now() }));
        const third = await acquireInstanceLock(dir, quiet, quiet);
        third.release();
    }, 10_000);

    it("lets a newer release take over, and the older one learn it has lost the folder", async () => {
        const dir = mkdtempSync(join(tmpdir(), "foreman-lock-"));
        const quiet = () => {};
        let lost = false;
        const old = await acquireInstanceLock(dir, () => (lost = true), quiet, { release: "20261201000000" });
        const fresh = await acquireInstanceLock(dir, quiet, quiet, { release: "20261211000000", takeoverMs: 50 });
        let restarted: unknown;
        void acquireInstanceLock(dir, quiet, quiet, { release: "20261201000000" }).then((l) => (restarted = l));
        await new Promise((r) => setTimeout(r, 300));
        expect(restarted).toBeUndefined();
        old.release(); // does nothing: the lock is no longer its own
        expect(existsSync(join(dir, "foreman.lock"))).toBe(true);
        expect(lost).toBe(false); // it notices on its next heartbeat, every 10 s
        fresh.release();
    }, 10_000);
});

describe("database backups", () => {
    it("copies the database into the data folder and keeps the newest copies", async () => {
        const dir = mkdtempSync(join(tmpdir(), "foreman-backup-"));
        const db = new DatabaseSync(join(dir, "foreman.db"));
        db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept')");
        for (let i = 0; i < 3; i++) {
            await backupNow({ db, dataDir: dir, keep: 2 });
            await new Promise((r) => setTimeout(r, 5));
        }
        const copies = readdirSync(join(dir, "backup"));
        expect(copies).toHaveLength(2);
        const copy = new DatabaseSync(join(dir, "backup", copies[1]!));
        expect(copy.prepare("SELECT v FROM t").get()).toEqual({ v: "kept" });
        copy.close();
        db.close();
    });
});
