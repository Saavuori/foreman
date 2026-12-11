import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { agentCapabilities } from "./capabilities/agents.ts";
import { opsCapabilities } from "./capabilities/ops.ts";
import { runCapabilities } from "./capabilities/runs.ts";
import { workCapabilities } from "./capabilities/work.ts";
import { notifyCapabilities } from "./capabilities/notify.ts";
import { vaultCapabilities } from "./capabilities/vault.ts";
import { flowCapabilities } from "./capabilities/flow.ts";
import { setupCapabilities } from "./capabilities/setup.ts";
import { connectionCapabilities } from "./capabilities/connections.ts";
import { ConnectionHub } from "./connections.ts";
import { BatchHub } from "./batches.ts";
import { Vault } from "./vault.ts";
import { NotifyHub } from "./notify.ts";
import { FlowHub } from "./flows.ts";
import { flowsCapabilities } from "./capabilities/flows.ts";
import { powerPlatformCapabilities } from "./capabilities/powerplatform.ts";
import { toolsCapabilities } from "./capabilities/tools.ts";
import { MockPowerPlatform } from "./mockpowerplatform.ts";
import { PowerPlatformHub } from "./powerplatform.ts";
import { MockJira } from "./jira.ts";
import { WorkHub } from "./work.ts";
import { Engine } from "./engine.ts";
import { Bus, Registry, type Services } from "./registry.ts";
import { SimulatedRuntime } from "./mock.ts";
import type { RuntimeAdapter } from "./runtime.ts";
import type { McpProbe } from "./connections.ts";
import { Store } from "./store.ts";
import { TriggerHub } from "./triggers.ts";

export * from "./schemas.ts";
export * from "./policy.ts";
export * from "./registry.ts";
export * from "./runtime.ts";
export * from "./mock.ts";
export * from "./timeline.ts";
export { renderPrompt, TriggerHub } from "./triggers.ts";
export { Engine } from "./engine.ts";
export { JiraClient, MockJira, MOCK_STATUSES, plainText, toDocument, toTicket } from "./jira.ts";
export { Vault } from "./vault.ts";
export { BatchHub, type Batch, type BatchProgress } from "./batches.ts";
export { flowMetrics, runTimeline } from "./flow.ts";
export * from "./tools.ts";
export { CONNECTION_PRESETS, ConnectionHub, ConnectionInput, ConnectionRules, cliDecision, commandMatches, splitArgs, type Connection, type ConnectionPreset, type McpProbe, type McpToolInfo } from "./connections.ts";
export { AGENT_TEMPLATES, loadSamples, removeSamples, setupStatus, type AgentTemplate, type SetupStep } from "./onboarding.ts";
export { WorkHub, defaultRank, ruleMatches } from "./work.ts";
export * from "./notify.ts";
export { FlowHub, FlowSettings, MockPowerAutomate, decidedBy, type FlowAnswer, type FlowAskRow, type FlowReply, type FlowRequest, type MockFlow } from "./flows.ts";
export { Store } from "./store.ts";
export { PowerPlatformHub, PowerPlatformClient, PowerPlatformError, PP_API_VERSION, type PpEnvironment, type PpGroup, type PpConnection } from "./powerplatform.ts";
export { MockPowerPlatform, MOCK_PP_ORIGIN, MOCK_PP_TENANT, MOCK_PP_PRINCIPALS, type MockHttpRequest, type MockHttpResponse } from "./mockpowerplatform.ts";

export interface ForemanOptions {
    dataDir: string;
    baseUrl: string;
    /** Extra runtimes besides the built-in simulator, e.g. the Copilot adapter. */
    runtimes?: RuntimeAdapter[];
    concurrency?: number;
    /** Use an in-memory database (tests). */
    memory?: boolean;
    simulatedStepDelayMs?: number;
    /** Delays between notification delivery retries (tests shorten them). */
    notifyRetryDelaysMs?: number[];
    /** First and longest wait between checks of a flow waiting for an answer in Teams (tests shorten them). */
    flowPollMs?: [number, number];
    /** Passphrase for the secrets vault. Without it a key file is kept in the data directory. */
    secretKey?: string;
    /** Starts an MCP server and lists its tools, for the Test button on a connection. Given by the server. */
    probeMcp?: McpProbe;
    /** SQLite journal mode; "delete" when the data folder is on a network share. Default "wal". */
    sqliteJournal?: "wal" | "delete";
    /** Where a person signs out, when the hosting platform signs people in (Azure Container Apps: `/.auth/logout`). */
    signOutUrl?: string;
}

/** Wire the store, engine, trigger hub and capability registry together. */
export function createForeman(options: ForemanOptions): Services & { start(): void; stop(): Promise<void> } {
    if (!options.memory) mkdirSync(options.dataDir, { recursive: true });
    const store = new Store(options.memory ? ":memory:" : join(options.dataDir, "foreman.db"), { journal: options.sqliteJournal });
    const bus = new Bus();
    const runtimes: Record<string, RuntimeAdapter> = { simulated: new SimulatedRuntime(options.simulatedStepDelayMs) };
    for (const runtime of options.runtimes ?? []) runtimes[runtime.name] = runtime;
    const vault = new Vault(store, { dataDir: options.dataDir, secretKey: options.secretKey, memory: options.memory });
    const connections = new ConnectionHub(store, bus, { dataDir: options.dataDir, memory: options.memory, probeMcp: options.probeMcp });
    const engine = new Engine(store, bus, runtimes, { concurrency: options.concurrency ?? 4, scrub: (data) => vault.scrubData(data), resolveSecrets: (text) => vault.resolve(text), connections });
    const triggers = new TriggerHub(store, engine, bus);
    const mockJira = new MockJira();
    const work = new WorkHub(store, engine, bus, { mockJiraUrl: `${options.baseUrl}/mock/jira`, baseUrl: options.baseUrl, vault });
    const powerPlatform = new PowerPlatformHub(store, bus, { vault, mock: new MockPowerPlatform() });
    const notify = new NotifyHub(store, bus, { baseUrl: options.baseUrl, retryDelaysMs: options.notifyRetryDelaysMs, vault });
    const flows = new FlowHub(store, bus, { baseUrl: options.baseUrl, vault, teams: notify.mockTeams, pollMs: options.flowPollMs });
    notify.setFlows(flows);
    flows.setNotify(notify);
    engine.setToolHost({ jira: () => work.jira(), powerPlatform: () => powerPlatform, flows: () => flows, agentName: (id) => store.getAgent(id)?.name });
    const batches = new BatchHub(store, bus, work, notify, { baseUrl: options.baseUrl });
    const registry = new Registry();
    registry.register(...agentCapabilities, ...runCapabilities, ...workCapabilities, ...notifyCapabilities, ...flowsCapabilities, ...vaultCapabilities, ...flowCapabilities, ...setupCapabilities, ...connectionCapabilities, ...powerPlatformCapabilities, ...toolsCapabilities, ...opsCapabilities);
    const services: Services = { store, bus, engine, connections, triggers, work, mockJira, notify, vault, batches, flows, powerPlatform, runtimes, registry, info: { version: "0.1.0", dataDir: options.memory ? "memory (nothing is saved)" : options.dataDir, baseUrl: options.baseUrl, startedAt: new Date().toISOString(), signOutUrl: options.signOutUrl } };
    registry.bind(services);
    // An answer from Teams is decided by the same capability as a click in Foreman, audited as the Teams user.
    flows.setDecider((approvalId, approve, reason, actor) => registry.invoke("approvals.decide", { approvalId, decision: approve ? "approve" : "deny", reason }, actor));
    return {
        ...services,
        start() {
            engine.recover();
            triggers.start();
            notify.start();
            flows.start();
            batches.start();
            work.start();
        },
        async stop() {
            triggers.stop();
            work.stop();
            batches.stop();
            flows.stop();
            notify.stop();
            await notify.settled();
            await work.settled();
            mockJira.setGenerator(0);
            await Promise.all(Object.values(runtimes).map((r) => r.dispose?.()));
            store.close();
        },
    };
}
