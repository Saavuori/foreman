import { z } from "zod";
import { cliToolName, flowDecision, flowToolName, type Connection } from "../connections.ts";
import { globToRegExp } from "../policy.ts";
import { defineCapability, type Ctx } from "../registry.ts";
import { FOREMAN_TOOLS, type ForemanTool } from "../tools.ts";

type Effect = "read" | "change" | "destructive" | null;
type State = "ready" | "practice" | "attention" | "not_set_up";

interface CatalogTool {
    name: string;
    title: string;
    description: string;
    /** What calling it does, as far as Foreman knows: an MCP server's own tools are not described to it. */
    effect: Effect;
    /** "Foreman" for Foreman's own tools, otherwise the connection the tool comes from. */
    source: string;
    /** What the connection's own rules say about this tool; null when none matches and the agent's guardrails decide. */
    rule: "allow" | "ask" | "deny" | null;
}

/** The connection's verdict on one MCP tool: deny wins, then ask, then allow, as in a run. */
function mcpRule(c: Connection, tool: string): CatalogTool["rule"] {
    for (const action of ["deny", "ask", "allow"] as const) if (c.rules[action].some((p) => globToRegExp(p).test(tool))) return action;
    return null;
}

interface Integration {
    id: string;
    name: string;
    about: string;
    state: State;
    stateText: string;
    settings: [string, string][];
    tools: CatalogTool[];
    /** Said when some tools cannot be listed yet, and how to list them. */
    toolsNote: string | null;
    connections: { id: string; name: string; kind: string; preset: string | null; description: string; toolName: string | null; toolsCheckedAt: string | null; usedBy: { id: string; name: string }[] }[];
    agents: { id: string; name: string }[];
    /** Connection presets that belong here, for adding one. */
    presets: string[];
}

const EFFECT: Record<ForemanTool["kind"], Effect> = { read: "read", "custom-tool": "change", destructive: "destructive", internal: null };
const foremanTools = (group: ForemanTool["group"]): CatalogTool[] => FOREMAN_TOOLS.filter((t) => t.group === group).map((t) => ({ name: t.name, title: t.title, description: t.description, effect: EFFECT[t.kind], source: "Foreman", rule: null }));

const GROUPS: { id: string; presets: string[] }[] = [
    { id: "jira", presets: ["jira"] },
    { id: "confluence", presets: ["confluence-dc", "confluence-cloud"] },
    { id: "github", presets: ["github-mcp", "github-cli"] },
    { id: "teams", presets: ["teams-post", "teams-ask"] },
    { id: "mcp", presets: ["microsoft-learn", "microsoft-release-communications", "azure-mcp", "custom-mcp"] },
];

function groupOf(c: Connection): string {
    return GROUPS.find((g) => c.preset && g.presets.includes(c.preset))?.id ?? (c.kind === "jira" ? "jira" : c.kind === "mcp" ? "mcp" : "other");
}

/** The tools a connection gives an agent, as far as they are known without starting anything. */
function connectionTools(ctx: Ctx, c: Connection): CatalogTool[] {
    if (c.kind === "cli" && c.cli) return [{ name: cliToolName(c.key), title: `Run ${c.cli.command}`, description: `Runs a ${c.cli.command} command, checked against the connection's rules first.`, effect: "change", source: c.name, rule: null }];
    if (c.kind === "flow" && c.flow) {
        const f = c.flow;
        const title = f.mode === "post" ? "Post to Teams" : f.mode === "ask" ? "Ask a person in Teams" : `Call the flow “${c.name}”`;
        return [{ name: flowToolName(c.key), title, description: c.description, effect: f.mode === "action" ? f.effect : "change", source: c.name, rule: flowDecision(c, flowToolName(c.key))?.action ?? null }];
    }
    // The effect is the server's own hint, shown for people; the guardrails go by the connection's rules.
    if (c.kind === "mcp") return (ctx.connections.knownTools(c.id)?.tools ?? []).map((t) => ({ name: t.name, title: t.name, description: t.description ?? "", effect: t.readOnly ? "read" : t.destructive ? "destructive" : null, source: c.name, rule: mcpRule(c, t.name) }));
    return [];
}

function describeConnection(ctx: Ctx, c: Connection) {
    return {
        id: c.id,
        name: c.name,
        kind: c.kind,
        preset: c.preset,
        description: c.description,
        toolName: c.kind === "cli" ? cliToolName(c.key) : c.kind === "flow" ? flowToolName(c.key) : null,
        toolsCheckedAt: c.kind === "mcp" ? (ctx.connections.knownTools(c.id)?.checkedAt ?? null) : null,
        usedBy: ctx.connections.usedBy(c.id).map((a) => ({ id: a.id, name: a.name })),
    };
}

function unique(agents: { id: string; name: string }[]) {
    return [...new Map(agents.map((a) => [a.id, a])).values()];
}

/** Agents whose active revision lists any of these tool names. */
function agentsWithTools(ctx: Ctx, names: Set<string>) {
    return ctx.store.listAgents().flatMap((a) => (ctx.store.getRevision(a.activeRevisionId)?.spec.tools.some((t) => names.has(t)) ? [{ id: a.id, name: a.name }] : []));
}

function fromConnections(ctx: Ctx, list: Connection[]) {
    const tools = list.flatMap((c) => connectionTools(ctx, c));
    const untested = list.filter((c) => c.kind === "mcp" && !ctx.connections.knownTools(c.id));
    return {
        tools,
        toolsNote: untested.length ? `An MCP server's tools are known once it has started. Press Test on ${untested.map((c) => `“${c.name}”`).join(", ")} to list them.` : null,
        connections: list.map((c) => describeConnection(ctx, c)),
        agents: unique(list.flatMap((c) => ctx.connections.usedBy(c.id).map((a) => ({ id: a.id, name: a.name })))),
    };
}

function powerPlatform(ctx: Ctx): Integration {
    const hub = ctx.powerPlatform;
    const s = hub.settings();
    const mock = hub.isMock();
    const reader = hub.identityReady("reader");
    const operator = hub.identityReady("operator");
    const tools = foremanTools("powerplatform");
    const protectedBy = [s.protectProduction && "production", s.protectDefault && "the default environment", s.protectedEnvironments.length && `${s.protectedEnvironments.length} more on the list`].filter(Boolean).join(", ");
    return {
        id: "powerplatform",
        name: "Power Platform",
        about: "Administer environments, users and roles in your tenant through Foreman's own tools: a reader identity for every read, an operator identity for changes, protected environments that refuse every change.",
        state: mock ? "practice" : reader.ok && operator.ok ? "ready" : "attention",
        stateText: mock ? "Practice tenant" : reader.ok && operator.ok ? "Connected" : !reader.ok ? reader.detail : operator.detail,
        settings: [
            ["Tenant", mock ? "Built-in practice tenant" : s.tenantId || "not set"],
            ["Reader identity", mock ? "practice" : reader.ok ? s.reader.clientId : "not set up"],
            ["Operator identity", mock ? "practice" : operator.ok ? s.operator.clientId : "not set up"],
            ["Protected from changes", protectedBy || "nothing"],
        ],
        tools,
        toolsNote: null,
        connections: [],
        agents: agentsWithTools(ctx, new Set(tools.map((t) => t.name))),
        presets: [],
    };
}

function jira(ctx: Ctx, list: Connection[]): Integration {
    const s = ctx.work.settings();
    const mock = ctx.work.isMock();
    const poll = ctx.work.lastPoll;
    const tools = foremanTools("jira");
    const own = fromConnections(ctx, list);
    const sign = s.auth.type === "basic" ? `email + API token (${s.auth.email})` : s.auth.type === "bearer" ? "personal access token" : "none";
    return {
        id: "jira",
        name: "Jira",
        about: "Where work comes from. Foreman takes tickets that match the intake filter and routes them to agents; agents given Jira can read tickets and, after approval, comment, create subtasks and move them.",
        state: mock ? "practice" : poll && !poll.ok ? "attention" : "ready",
        stateText: mock ? "Built-in mock Jira" : poll && !poll.ok ? `Last check failed: ${poll.detail}` : s.enabled ? "Taking tickets" : "Connected, intake paused",
        settings: [
            ["Site", mock ? "Built-in mock Jira" : `${s.baseUrl} (${s.flavor === "datacenter" ? "Data Center" : "Cloud"})`],
            ...(mock ? [] : [["Sign-in", sign] as [string, string]]),
            ["Intake", `${s.enabled ? "on" : "paused"} · ${s.jql}`],
            ["Updates to tickets", s.writeBack.enabled ? "Foreman comments and moves status" : "off"],
        ],
        tools,
        toolsNote: null,
        connections: own.connections,
        agents: unique([...agentsWithTools(ctx, new Set(tools.map((t) => t.name))), ...own.agents]),
        presets: ["jira"],
    };
}

function viaConnections(ctx: Ctx, id: string, name: string, about: string, list: Connection[], presets: string[], empty: string): Integration {
    const own = fromConnections(ctx, list);
    return {
        id,
        name,
        about,
        state: list.length ? "ready" : "not_set_up",
        stateText: list.length ? `${list.length} connection${list.length === 1 ? "" : "s"}` : empty,
        settings: list.map((c) => [c.name, c.description] as [string, string]),
        ...own,
        presets,
    };
}

function teams(ctx: Ctx, list: Connection[]): Integration {
    const channels = ctx.notify.listChannels().filter((c) => c.kind === "teams_flow" || c.kind === "teams");
    const flows = ctx.flows.settings();
    const rules = ctx.notify.listRules().filter((r) => r.enabled);
    const mockOrigin = ctx.flows.mock.origin + "/";
    const asking = channels.filter((c) => c.kind === "teams_flow" && c.enabled && rules.some((r) => r.channelId === c.id && (!r.events.length || r.events.includes("approval_needed"))));
    const practice = channels.length > 0 && channels.every((c) => !c.webhookUrl || c.webhookUrl.startsWith(mockOrigin));
    const own = fromConnections(ctx, list);
    const missing = channels.filter((c) => c.kind === "teams_flow" && !c.webhookUrl);
    return {
        id: "teams",
        name: "Teams",
        about: "Reached only through Power Automate flows Foreman calls: notifications and approval cards in channels, people approving or answering from Teams, and agents posting or asking a person.",
        state: !channels.length && !list.length ? "not_set_up" : missing.length ? "attention" : practice ? "practice" : "ready",
        stateText: !channels.length && !list.length ? "No Teams channel or flow yet" : missing.length ? `${missing.map((c) => `“${c.name}”`).join(", ")} needs a flow address` : practice ? "Practice flows" : `${channels.length} channel${channels.length === 1 ? "" : "s"}`,
        settings: [
            ["Channels", channels.length ? channels.map((c) => `${c.name}${c.kind === "teams" ? " (links only)" : ""}${c.enabled ? "" : " (off)"}`).join(", ") : "none"],
            ["Approvals from Teams", asking.length ? `answered in ${asking.map((c) => c.name).join(", ")}` : "not sent to a Power Automate channel"],
            ["Who may decide", flows.approvers.length ? `${flows.approvers.length} named ${flows.approvers.length === 1 ? "person" : "people"}` : "anyone who sees the card"],
            ["Entra sign-in for flows", flows.clientId && flows.secretName ? `app ${flows.clientId}` : "not set (flow addresses only)"],
        ],
        ...own,
        presets: ["teams-post", "teams-ask"],
    };
}

/** Every place agents and Foreman reach, with its settings and the tools it gives agents. */
export function catalog(ctx: Ctx): Integration[] {
    const byGroup = new Map<string, Connection[]>();
    for (const c of ctx.connections.list()) byGroup.set(groupOf(c), [...(byGroup.get(groupOf(c)) ?? []), c]);
    const get = (id: string) => byGroup.get(id) ?? [];
    return [
        powerPlatform(ctx),
        jira(ctx, get("jira")),
        viaConnections(ctx, "confluence", "Confluence", "Search and read Confluence pages through the mcp-atlassian MCP server, for Data Center or Cloud.", get("confluence"), ["confluence-dc", "confluence-cloud"], "Not connected"),
        viaConnections(ctx, "github", "GitHub", "Repositories, issues and pull requests, through GitHub's MCP server or the gh command line, each signed in with its own token and checked against its rules.", get("github"), ["github-mcp", "github-cli"], "Not connected"),
        teams(ctx, get("teams")),
        viaConnections(ctx, "mcp", "MCP servers", "Any MCP server, hosted (an address) or started by Foreman (a program): Microsoft Learn, Microsoft's release communications, the Azure MCP server, or your own.", get("mcp"), ["microsoft-learn", "microsoft-release-communications", "azure-mcp", "custom-mcp"], "None connected"),
        viaConnections(ctx, "other", "Other tools", "The Azure and Power Platform command lines, Power Automate flows agents call, and any other command-line tool.", get("other"), ["azure-cli", "power-platform-cli", "power-automate", "custom-cli"], "Nothing else connected"),
    ];
}

export const toolsCapabilities = [
    defineCapability({
        name: "tools.catalog",
        title: "Tools and integrations",
        description:
            "Everything Foreman and its agents reach, one entry per integration: Power Platform, Jira, Confluence, GitHub, Teams, MCP servers (Microsoft Learn, release communications, Azure, your own) and other tools. Each says whether it is set up (state: ready, practice, attention or not_set_up, with stateText), its main settings (never a secret), the tools it gives agents (name as the agent sees it, what calling it does: read, change or destructive, and where it comes from), the connections it is made of, and which agents use it. An MCP server's tools are listed once connections.test has started it, with the server's own description and read-only or destructive hint (shown for people; the guardrails go by the connection's rules). Use it to see what is available before giving an agent tools; change settings with powerplatform.configure, jira.configure, flows.configure, channels.* and connections.*.",
        readOnly: true,
        input: z.object({ id: z.string().optional().describe("Only this integration: powerplatform, jira, confluence, github, teams, mcp or other") }),
        handler: (ctx, { id }) => (id ? catalog(ctx).filter((i) => i.id === id) : catalog(ctx)),
    }),
];
