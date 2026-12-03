import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { McpServerSpec, type AgentSpec, type PolicyRule } from "./schemas.ts";
import { globToRegExp, type PolicyDecision } from "./policy.ts";
import type { Bus } from "./registry.ts";
import type { Store } from "./store.ts";

/**
 * Connections are the tools agents use — an MCP server, a command-line tool or Foreman's Jira
 * tools — set up once and switched on per agent. Their rules travel with them, so every agent
 * that uses "Azure CLI" gets the same guardrails for `az` without anyone writing them twice.
 */

/** Command-line rules are word patterns: `az * list` matches `az group list --output table`. */
export const ConnectionRules = z.object({
    allow: z.array(z.string().min(1)).default([]),
    ask: z.array(z.string().min(1)).default([]),
    deny: z.array(z.string().min(1)).default([]),
});
export type ConnectionRules = z.infer<typeof ConnectionRules>;

export const CliConfig = z.object({
    /** The program to run, e.g. `az`. Found on the server's PATH. */
    command: z.string().min(1).regex(/^[\w.\-\\/: ]+$/, "a program name or path, without arguments"),
    /** Extra environment for the program. Values may hold `{{secret:NAME}}` and `{{connection_home}}`. */
    env: z.record(z.string(), z.string()).default({}),
    /** Arguments for the Test button and for simulated runs, e.g. `["version"]`. */
    testArgs: z.array(z.string()).default(["--version"]),
    timeoutSeconds: z.number().int().min(5).max(1800).default(120),
});
export type CliConfig = z.infer<typeof CliConfig>;

export const JiraAccess = z.object({ writes: z.boolean().default(false) });

/** One thing an agent fills in when it calls an action flow. */
export const FlowField = z.object({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, "letters, digits and underscores, starting with a letter"),
    description: z.string().max(200).default(""),
    type: z.enum(["string", "number", "boolean"]).default("string"),
    required: z.boolean().default(true),
});
export type FlowField = z.infer<typeof FlowField>;

/** A Power Automate flow agents call as a tool. */
export const FlowConfig = z.object({
    /** Name of the stored secret that holds the flow's trigger address: the address is a credential. */
    urlSecret: z.string().min(1),
    /** The trigger lets in only named Entra users; Foreman signs in with the settings from flows.configure. */
    entra: z.boolean().default(false),
    /** `post`: a message to Teams that Foreman builds; `ask`: a question to a person in Teams; `action`: any flow with its own inputs. */
    mode: z.enum(["action", "post", "ask"]).default("action"),
    /** For an action flow: what the agent fills in. */
    inputs: z.array(FlowField).max(30).default([]),
    /** What calling it does, for the guardrails: `read` changes nothing, `destructive` deletes or overwrites. */
    effect: z.enum(["read", "change", "destructive"]).default("change"),
    /** The approval line, with {{field}} for the agent's inputs, e.g. `Create Planner task "{{title}}"`. */
    summary: z.string().max(200).default(""),
    /** How long to wait for a flow that answers 202 before telling the agent it is still running. */
    waitSeconds: z.number().int().min(0).max(600).default(60),
});
export type FlowConfig = z.infer<typeof FlowConfig>;

export const ConnectionKind = z.enum(["mcp", "cli", "jira", "flow"]);
export type ConnectionKind = z.infer<typeof ConnectionKind>;

export const ConnectionInput = z.object({
    name: z.string().min(1).max(60),
    description: z.string().max(500).default(""),
    kind: ConnectionKind,
    preset: z.string().nullable().default(null),
    mcp: McpServerSpec.optional(),
    cli: CliConfig.optional(),
    jira: JiraAccess.optional(),
    flow: FlowConfig.optional(),
    rules: ConnectionRules.prefault({}),
    /** What a person has to do once, outside Foreman, e.g. sign in. Shown on the connection. */
    setupNote: z.string().max(2000).default(""),
});
export type ConnectionInput = z.infer<typeof ConnectionInput>;

export type Connection = ConnectionInput & { id: string; key: string; createdAt: string; updatedAt: string };

/** Foreman's Jira tools that change a ticket. */
const JIRA_WRITE_TOOLS = ["jira_add_comment", "jira_create_subtask", "jira_transition"];
const JIRA_READ_TOOLS = ["jira_get_issue", "jira_search"];

// ── Presets ────────────────────────────────────────────────────────────────

export interface PresetField {
    key: string;
    label: string;
    hint?: string;
    /** `secret` holds the name of a stored secret; the form stores the value first. */
    type: "text" | "secret" | "boolean";
    /** The form can fill this field with the address of a practice flow of this kind (mockflows.create). */
    practice?: "teams" | "action";
    required?: boolean;
    default?: string | boolean;
    placeholder?: string;
}

export interface ConnectionPreset {
    id: string;
    name: string;
    kind: ConnectionKind;
    description: string;
    /** What has to be on the server for it to work. */
    needs: string;
    fields: PresetField[];
    build(values: Record<string, string | boolean | undefined>): Omit<ConnectionInput, "name" | "kind" | "preset">;
}

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v.trim() : "");
/** Microsoft Learn's own cap on a search answer, as a query parameter. */
function tokenBudget(v: string | boolean | undefined): string {
    const n = str(v);
    if (!n) return "";
    if (!/^\d{3,6}$/.test(n)) throw new Error("Most tokens per search answer is a whole number, such as 2000");
    return `?maxTokenBudget=${n}`;
}
const secretRef = (name: string) => `{{secret:${name}}}`;
const optionalEnv = (pairs: [string, string][]): Record<string, string> => Object.fromEntries(pairs.filter(([, v]) => v));

const AZ_RULES: ConnectionRules = {
    allow: ["az version", "az account show", "az account list", "az * list", "az * * list", "az * show", "az * * show"],
    ask: [],
    deny: ["az * delete", "az * * delete", "az * * * delete", "az login", "az logout"],
};
const PAC_RULES: ConnectionRules = {
    allow: ["pac help", "pac org who", "pac auth list", "pac * list", "pac * * list"],
    ask: [],
    deny: ["pac * delete", "pac * * delete", "pac admin reset", "pac auth create", "pac auth clear", "pac auth delete"],
};

const GH_RULES: ConnectionRules = {
    allow: ["gh * list", "gh * view", "gh * status", "gh * diff", "gh * checks", "gh search"],
    ask: [],
    deny: ["gh * delete", "gh * * delete", "gh auth", "gh secret", "gh ssh-key", "gh gpg-key", "gh extension", "gh alias", "gh config"],
};

/** "title, plan, due?" → required strings title and plan, optional due. A `:number` or `:boolean` suffix sets the type. */
export function parseFlowInputs(text: string): FlowField[] {
    return text
        .split(/[,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
            const m = /^([A-Za-z][A-Za-z0-9_]*)(\?)?(?::(string|number|boolean))?$/.exec(s);
            if (!m) throw new Error(`“${s}” is not a field name: use letters, digits and underscores, optionally ending in ? (optional) or :number / :boolean`);
            return FlowField.parse({ name: m[1], required: !m[2], type: m[3] ?? "string" });
        });
}

const FLOW_ADDRESS: PresetField = { key: "url", label: "Flow address", hint: "The HTTP URL of the flow's “When an HTTP request is received” trigger. It works like a password.", type: "secret", required: true };
const FLOW_ENTRA: PresetField = { key: "entra", label: "The trigger lets in only Foreman's Entra app", hint: "“Who can trigger the flow” is set to specific users. Foreman signs in with the app set under Tools → Teams.", type: "boolean", default: false };

export const CONNECTION_PRESETS: ConnectionPreset[] = [
    {
        id: "jira",
        name: "Jira",
        kind: "jira",
        description: "Foreman's own Jira tools: read tickets, and optionally comment, create subtasks and move tickets. Uses the Jira site set under Tools → Jira.",
        needs: "Nothing extra. Works with the practice Jira and with your own Jira.",
        fields: [{ key: "writes", label: "Let agents change tickets", hint: "Comment, create subtasks and change status. Each change waits for a person's approval unless you allow it below.", type: "boolean", default: true }],
        build: (v) => ({
            description: "Read tickets" + (v.writes ? "; comment, create subtasks and change status after approval" : ""),
            jira: { writes: !!v.writes },
            rules: { allow: [], ask: v.writes ? [...JIRA_WRITE_TOOLS] : [], deny: [] },
            setupNote: "",
        }),
    },
    {
        id: "confluence-dc",
        name: "Confluence (Data Center)",
        kind: "mcp",
        description: "Search and read Confluence pages through the mcp-atlassian MCP server, signed in with a personal access token.",
        needs: "uv on the server (it runs `uvx mcp-atlassian`), and the Copilot runtime (a Copilot account or the agent's own model key): MCP servers do not load in the simulator.",
        fields: [
            { key: "url", label: "Confluence address", type: "text", required: true, placeholder: "https://confluence.example.com" },
            { key: "token", label: "Personal access token", hint: "Confluence → your profile → Personal Access Tokens.", type: "secret", required: true },
            { key: "spaces", label: "Only these spaces", hint: "Space keys separated by commas, e.g. ENG,OPS. Empty means every space the token can see.", type: "text" },
            { key: "readOnly", label: "Read only", hint: "Switch off creating and editing pages.", type: "boolean", default: true },
        ],
        build: (v) => ({
            description: `Confluence at ${str(v.url)}${str(v.spaces) ? `, spaces ${str(v.spaces)}` : ""}${v.readOnly ? ", read only" : ""}`,
            mcp: { type: "stdio", command: "uvx", args: ["mcp-atlassian"], env: optionalEnv([["CONFLUENCE_URL", str(v.url)], ["CONFLUENCE_PERSONAL_TOKEN", secretRef(str(v.token))], ["CONFLUENCE_SPACES_FILTER", str(v.spaces)], ["READ_ONLY_MODE", v.readOnly ? "true" : "false"]]) },
            rules: { allow: [], ask: [], deny: [] },
            setupNote: "Install uv once on the server: winget install astral-sh.uv",
        }),
    },
    {
        id: "confluence-cloud",
        name: "Confluence (Cloud)",
        kind: "mcp",
        description: "Search and read Confluence Cloud pages through the mcp-atlassian MCP server, signed in with your email and an API token.",
        needs: "uv on the server (it runs `uvx mcp-atlassian`), and the Copilot runtime (a Copilot account or the agent's own model key): MCP servers do not load in the simulator.",
        fields: [
            { key: "url", label: "Confluence address", type: "text", required: true, placeholder: "https://your-team.atlassian.net/wiki" },
            { key: "email", label: "Atlassian account email", type: "text", required: true },
            { key: "token", label: "API token", hint: "id.atlassian.com → Security → API tokens.", type: "secret", required: true },
            { key: "spaces", label: "Only these spaces", hint: "Space keys separated by commas. Empty means every space.", type: "text" },
            { key: "readOnly", label: "Read only", type: "boolean", default: true },
        ],
        build: (v) => ({
            description: `Confluence Cloud at ${str(v.url)}${str(v.spaces) ? `, spaces ${str(v.spaces)}` : ""}${v.readOnly ? ", read only" : ""}`,
            mcp: { type: "stdio", command: "uvx", args: ["mcp-atlassian"], env: optionalEnv([["CONFLUENCE_URL", str(v.url)], ["CONFLUENCE_USERNAME", str(v.email)], ["CONFLUENCE_API_TOKEN", secretRef(str(v.token))], ["CONFLUENCE_SPACES_FILTER", str(v.spaces)], ["READ_ONLY_MODE", v.readOnly ? "true" : "false"]]) },
            rules: { allow: [], ask: [], deny: [] },
            setupNote: "Install uv once on the server: winget install astral-sh.uv",
        }),
    },
    {
        id: "github-mcp",
        name: "GitHub (MCP server)",
        kind: "mcp",
        description: "GitHub's own MCP server: repositories, issues, pull requests and code as tools, signed in with a fine-grained personal access token. Read only unless you switch it off; each tool can still be narrowed with the rules.",
        needs: "The Copilot runtime (a Copilot account or the agent's own model key): MCP servers do not load in the simulator. Not for GitHub Enterprise Server.",
        fields: [
            { key: "token", label: "Personal access token", hint: "GitHub → Settings → Developer settings → Fine-grained tokens. Give it only the repositories and permissions the agents need.", type: "secret", required: true },
            { key: "toolsets", label: "Toolsets", hint: "Comma-separated, e.g. repos,issues,pull_requests,actions. Empty means GitHub's default set (repos, issues, pull requests).", type: "text", placeholder: "repos,issues,pull_requests" },
            { key: "readOnly", label: "Read only", hint: "Only tools that do not change anything on GitHub.", type: "boolean", default: true },
        ],
        build: (v) => ({
            description: `GitHub MCP server${str(v.toolsets) ? `, toolsets ${str(v.toolsets)}` : ""}${v.readOnly ? ", read only" : ""}`,
            mcp: { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: optionalEnv([["Authorization", `Bearer ${secretRef(str(v.token))}`], ["X-MCP-Toolsets", str(v.toolsets)], ["X-MCP-Readonly", v.readOnly ? "true" : ""]]) },
            rules: { allow: [], ask: [], deny: [] },
            setupNote: "",
        }),
    },
    {
        id: "github-cli",
        name: "GitHub CLI (gh)",
        kind: "cli",
        description: "Runs `gh` commands for the agent, signed in with a token from Secrets. Listing and viewing are allowed, deleting and changing sign-in are refused, anything else waits for approval. Works on every runtime, unlike an MCP server.",
        needs: "The GitHub CLI on the server.",
        fields: [{ key: "token", label: "Personal access token", hint: "A fine-grained token with only the repositories and permissions the agents need.", type: "secret", required: true }],
        build: (v) => ({
            description: "GitHub CLI signed in with its own token",
            cli: { command: "gh", env: { GH_TOKEN: secretRef(str(v.token)), GH_PROMPT_DISABLED: "1" }, testArgs: ["api", "user", "--jq", ".login"], timeoutSeconds: 300 },
            rules: GH_RULES,
            setupNote: "",
        }),
    },
    {
        id: "azure-cli",
        name: "Azure CLI (az)",
        kind: "cli",
        description: "Runs `az` commands for the agent. Listing and showing are allowed, deleting is refused, anything else waits for approval. Foreman runs the program itself, without a shell.",
        needs: "The Azure CLI on the server.",
        fields: [{ key: "ownSignIn", label: "Own sign-in", hint: "Keep this connection's Azure sign-in apart from the one on this computer. You sign it in once with the command shown after saving.", type: "boolean", default: true }],
        build: (v) => ({
            description: "Azure CLI" + (v.ownSignIn ? " with its own sign-in" : " signed in as this computer's user"),
            cli: { command: "az", env: optionalEnv([["AZURE_CONFIG_DIR", v.ownSignIn ? "{{connection_home}}" : ""]]), testArgs: ["account", "show"], timeoutSeconds: 300 },
            rules: AZ_RULES,
            setupNote: v.ownSignIn
                ? 'Sign this connection in once, in PowerShell on the server: $env:AZURE_CONFIG_DIR = "{{connection_home}}"; az login --service-principal --username <app id> --tenant <tenant id> --password <secret>   (or plain `az login` for a person\'s account)'
                : "Uses whoever ran `az login` on the server.",
        }),
    },
    {
        id: "power-platform-cli",
        name: "Power Platform CLI (pac)",
        kind: "cli",
        description: "Runs `pac` commands for the agent. Listing is allowed, deleting and changing sign-in are refused, anything else waits for approval. For administering environments, users and roles, the tools under Tools → Power Platform are better: separate reader and operator sign-ins and protected environments.",
        needs: "The Power Platform CLI on the server, signed in with `pac auth create`.",
        fields: [],
        build: () => ({
            description: "Power Platform CLI, using the auth profile selected on the server",
            cli: { command: "pac", env: {}, testArgs: ["org", "who"], timeoutSeconds: 600 },
            rules: PAC_RULES,
            setupNote: "pac keeps its sign-in per user on the server: run `pac auth create` there (with --applicationId, --clientSecret and --tenant for an app registration). Every pac connection uses the profile selected with `pac auth select`.",
        }),
    },
    {
        id: "azure-mcp",
        name: "Azure MCP server",
        kind: "mcp",
        description: "Microsoft's Azure MCP server: Azure resources as tools. An alternative to the Azure CLI that can sign in with its own app registration.",
        needs: "Node.js on the server (it runs `npx @azure/mcp`), and the Copilot runtime (a Copilot account or the agent's own model key): MCP servers do not load in the simulator.",
        fields: [
            { key: "readOnly", label: "Read only", hint: "Only tools that do not change anything.", type: "boolean", default: true },
            { key: "tenantId", label: "Tenant id", hint: "With client id and secret: sign in as this app registration. Leave all three empty to use the server's `az login`.", type: "text" },
            { key: "clientId", label: "Client (app) id", type: "text" },
            { key: "clientSecret", label: "Client secret", type: "secret" },
        ],
        build: (v) => ({
            description: "Azure MCP server" + (v.readOnly ? ", read only" : "") + (str(v.clientId) ? ", own app registration" : ""),
            mcp: { type: "stdio", command: "npx", args: ["-y", "@azure/mcp@latest", "server", "start", ...(v.readOnly ? ["--read-only"] : [])], env: optionalEnv([["AZURE_TENANT_ID", str(v.tenantId)], ["AZURE_CLIENT_ID", str(v.clientId)], ["AZURE_CLIENT_SECRET", str(v.clientSecret) ? secretRef(str(v.clientSecret)) : ""]]) },
            rules: { allow: [], ask: [], deny: [] },
            setupNote: "",
        }),
    },
    {
        id: "teams-post",
        name: "Post to Teams (Power Automate)",
        kind: "flow",
        description: "Lets an agent post a message to a Teams channel or chat through a Power Automate flow. The agent gives a title, text, facts and a link; Foreman builds the card, so an agent cannot add buttons or make something that looks like an approval.",
        needs: "A flow built from Foreman's “notify and ask” template (Power Automate Premium, for its HTTP trigger).",
        fields: [{ ...FLOW_ADDRESS, practice: "teams" }, FLOW_ENTRA],
        build: (v) => ({
            description: "Posts messages to Teams through a Power Automate flow",
            flow: FlowConfig.parse({ urlSecret: str(v.url), entra: !!v.entra, mode: "post" }),
            rules: { allow: ["*"], ask: [], deny: [] },
            setupNote: "In Power Automate, import Foreman's “notify and ask” flow template (see the notifications guide), choose the Teams channel, save, and paste the trigger's HTTP URL here.",
        }),
    },
    {
        id: "teams-ask",
        name: "Ask a person in Teams (Power Automate)",
        kind: "flow",
        description: "Lets an agent put a question to a named person (or the flow's channel) in Teams and wait for the answer. It is a question, not an approval: the answer cannot decide anything in Foreman.",
        needs: "A flow built from Foreman's “notify and ask” template, with its Response set to asynchronous (Power Automate Premium).",
        fields: [{ ...FLOW_ADDRESS, practice: "teams" }, FLOW_ENTRA],
        build: (v) => ({
            description: "Asks people in Teams through a Power Automate flow and waits for the answer",
            flow: FlowConfig.parse({ urlSecret: str(v.url), entra: !!v.entra, mode: "ask" }),
            rules: { allow: ["*"], ask: [], deny: [] },
            setupNote: "Import Foreman's “notify and ask” flow template, turn on “Asynchronous response” in its Response action, save, and paste the trigger's HTTP URL here.",
        }),
    },
    {
        id: "power-automate",
        name: "Other Power Automate flow",
        kind: "flow",
        description: "Any flow with a “When an HTTP request is received” trigger, called by agents as a tool: open a Planner task, email the service desk, update a list. You say what the agent fills in and what calling it does; the guardrails decide from that.",
        needs: "A flow with an HTTP trigger (Power Automate Premium). Its trigger schema should accept Foreman's request: { foreman, mode, input }.",
        fields: [
            { ...FLOW_ADDRESS, practice: "action" },
            FLOW_ENTRA,
            { key: "inputs", label: "What the agent fills in", hint: "Field names separated by commas. End a name with ? if it may be left out, add :number or :boolean for other types. Example: title, plan, due?", type: "text", placeholder: "title, plan, due?" },
            { key: "summary", label: "Approval line", hint: "What a person reads before approving. {{field}} is replaced by the agent's value.", type: "text", placeholder: "Create Planner task “{{title}}” in {{plan}}" },
            { key: "changes", label: "Calling it changes something", hint: "Off for a flow that only looks things up: then it runs without asking under every autonomy level.", type: "boolean", default: true },
            { key: "destructive", label: "Calling it deletes or overwrites something", hint: "Then it is refused until a guardrail rule names it.", type: "boolean", default: false },
        ],
        build: (v) => ({
            description: "A Power Automate flow agents call as a tool",
            flow: FlowConfig.parse({ urlSecret: str(v.url), entra: !!v.entra, mode: "action", inputs: parseFlowInputs(str(v.inputs)), summary: str(v.summary), effect: v.destructive ? "destructive" : v.changes === false ? "read" : "change" }),
            rules: { allow: [], ask: [], deny: [] },
            setupNote: "In the flow, read the agent's values from triggerBody()?['input'], and end with a Response action whose body says what happened. Turn on “Asynchronous response” if it takes more than a minute.",
        }),
    },
    {
        id: "custom-cli",
        name: "Other command-line tool",
        kind: "cli",
        description: "Any program on the server, run without a shell. Add rules for which commands are allowed.",
        needs: "The program on the server's PATH.",
        fields: [
            { key: "command", label: "Program", type: "text", required: true, placeholder: "kubectl" },
            { key: "testArgs", label: "Test with", hint: "Arguments that only read, e.g. --version.", type: "text", default: "--version" },
        ],
        build: (v) => ({
            description: `Runs ${str(v.command)}`,
            cli: { command: str(v.command), env: {}, testArgs: splitArgs(str(v.testArgs) || "--version"), timeoutSeconds: 120 },
            rules: { allow: [], ask: [], deny: [] },
            setupNote: "",
        }),
    },
    {
        id: "microsoft-learn",
        name: "Microsoft Learn",
        kind: "mcp",
        description: "Microsoft's official documentation and code samples through the Microsoft Learn MCP server: search, fetch a whole page, find code samples. Public and read only, so its tools run without asking.",
        needs: "The server must reach learn.microsoft.com. The Copilot runtime (a Copilot account or the agent's own model key): MCP servers do not load in the simulator.",
        fields: [{ key: "maxTokenBudget", label: "Most tokens per search answer", hint: "Caps how much one search returns, to keep the agent's context small. Empty leaves it to the server.", type: "text", placeholder: "2000" }],
        build: (v) => ({
            description: "Microsoft Learn documentation and code samples, read only",
            mcp: { type: "http", url: `https://learn.microsoft.com/api/mcp${tokenBudget(v.maxTokenBudget)}`, headers: {} },
            rules: { allow: ["*"], ask: [], deny: [] },
            setupNote: "",
        }),
    },
    {
        id: "microsoft-release-communications",
        name: "Microsoft release communications",
        kind: "mcp",
        description: "The Microsoft 365 roadmap and Azure updates through Microsoft's release communications MCP server: recent items, or one by its id. Public and read only, so its tools run without asking.",
        needs: "The server must reach www.microsoft.com. The Copilot runtime (a Copilot account or the agent's own model key): MCP servers do not load in the simulator.",
        fields: [],
        build: () => ({
            description: "Microsoft 365 roadmap and Azure updates, read only",
            mcp: { type: "http", url: "https://www.microsoft.com/releasecommunications/mcp", headers: {} },
            rules: { allow: ["*"], ask: [], deny: [] },
            setupNote: "",
        }),
    },
    {
        id: "custom-mcp",
        name: "Other MCP server",
        kind: "mcp",
        description: "Any MCP server: an address (http), or a program the server starts (stdio). Say which of its tools only read; those run without asking, and the rest follow the agent's autonomy.",
        needs: "The Copilot runtime (a Copilot account or the agent's own model key): MCP servers do not load in the simulator.",
        fields: [
            { key: "url", label: "Address (http)", hint: "For a server that is already running, e.g. a vendor's hosted MCP server.", type: "text", placeholder: "https://example.com/mcp" },
            { key: "command", label: "Program (stdio)", hint: "For a server Foreman starts, e.g. npx. Leave empty when you gave an address.", type: "text", placeholder: "npx" },
            { key: "args", label: "Arguments", type: "text", placeholder: "-y @some/mcp-server" },
            { key: "token", label: "Key or token", hint: "Only if the server needs one.", type: "secret" },
            { key: "tokenIn", label: "Where the key goes", hint: "For an address: the header name. Authorization (the default) sends “Bearer <key>”; any other header, such as X-Api-Key, sends the key alone. For a program: the environment variable it reads, such as API_KEY.", type: "text", placeholder: "Authorization" },
            { key: "readTools", label: "Tools that only read", hint: "Tool names separated by commas; * matches anything. They run without asking. Press Test after saving to see the names.", type: "text", placeholder: "search_*, get_*" },
        ],
        build: (v) => {
            const url = str(v.url);
            const command = str(v.command);
            if (!url && !command) throw new Error("Give the server's address, or the program that starts it");
            if (url && !/^https?:\/\/[^/]/i.test(url)) throw new Error("The address must start with https:// (or http:// for a server on this machine)");
            const token = str(v.token);
            const where = str(v.tokenIn) || (url ? "Authorization" : "");
            if (token && !url && !where) throw new Error("Say which environment variable the program reads the key from");
            if (where && !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(where)) throw new Error(`“${where}” is not a header or variable name: letters, digits, - and _`);
            const value = token ? (url && where.toLowerCase() === "authorization" ? `Bearer ${secretRef(token)}` : secretRef(token)) : "";
            return {
                description: url ? `MCP server at ${url}` : `MCP server: ${command} ${str(v.args)}`.trim(),
                mcp: url ? { type: "http", url, headers: optionalEnv([[where, value]]) } : { type: "stdio", command, args: splitArgs(str(v.args)), env: optionalEnv([[where, value]]) },
                rules: { allow: str(v.readTools).split(/[,\s]+/).filter(Boolean), ask: [], deny: [] },
                setupNote: "",
            };
        },
    },
];

// ── Command lines ──────────────────────────────────────────────────────────

/** Characters a shell would act on. Arguments holding them are refused, so nothing can be chained. */
const SHELL_CHARS = /[&|;<>`$^%!\r\n"]/;

/** Split a command line into arguments, honouring single and double quotes. No escapes, no expansion. */
export function splitArgs(line: string): string[] {
    const args: string[] = [];
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line))) args.push(m[1] ?? m[2] ?? m[3]!);
    return args;
}

/** Word-pattern match: `*` is exactly one word, and the command may carry more arguments after the pattern. */
export function commandMatches(pattern: string, words: string[]): boolean {
    const parts = pattern.trim().split(/\s+/);
    if (parts.length > words.length) return false;
    return parts.every((p, i) => p === "*" || p.toLowerCase() === words[i]!.toLowerCase());
}

/** The connection's own verdict on a command, or null when none of its rules match. Deny wins, then ask, then allow. */
export function cliDecision(rules: ConnectionRules, words: string[]): PolicyDecision | null {
    for (const action of ["deny", "ask", "allow"] as const) {
        const hit = rules[action].find((p) => commandMatches(p, words));
        if (hit) return { action, reason: `connection rule "${hit}" → ${action}` };
    }
    return null;
}

export interface CliResult {
    exitCode: number | null;
    output: string;
    timedOut: boolean;
}

/** Why these arguments cannot be run, or null. Checked before a person is asked to approve them. */
export function unsafeArgs(args: string[]): string | null {
    const bad = args.find((a) => SHELL_CHARS.test(a));
    return bad === undefined ? null : `The argument ${JSON.stringify(bad)} contains a character a shell would act on (& | ; < > \` $ ^ % ! or a quote inside). Run one plain command.`;
}

/** Run a program without a shell (Windows needs one for .cmd launchers; the arguments are checked first). */
export function runProgram(command: string, args: string[], opts: { env: Record<string, string>; timeoutSeconds: number; signal?: AbortSignal; maxChars?: number }): Promise<CliResult> {
    const unsafe = unsafeArgs(args);
    if (unsafe) return Promise.reject(new Error(unsafe));
    const max = opts.maxChars ?? 20_000;
    const windows = process.platform === "win32";
    const quoted = windows ? args.map((a) => (/[\s]/.test(a) || a === "" ? `"${a}"` : a)) : args;
    return new Promise((resolve, reject) => {
        const child = spawn(command, quoted, { env: { ...process.env, ...opts.env }, shell: windows, windowsHide: true, cwd: tmpdir() });
        let output = "";
        let timedOut = false;
        const add = (chunk: Buffer) => {
            if (output.length < max) output += chunk.toString("utf8");
        };
        child.stdout.on("data", add);
        child.stderr.on("data", add);
        const stop = () => child.kill();
        const timer = setTimeout(() => ((timedOut = true), stop()), opts.timeoutSeconds * 1000);
        opts.signal?.addEventListener("abort", stop, { once: true });
        child.on("error", (e) => (clearTimeout(timer), reject(new Error(`Could not start ${command}: ${e.message}`))));
        child.on("close", (code) => {
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", stop);
            resolve({ exitCode: code, output: output.length > max ? output.slice(0, max) + "\n… (output cut)" : output, timedOut });
        });
    });
}

// ── The hub ────────────────────────────────────────────────────────────────

const SCHEMA = `
CREATE TABLE IF NOT EXISTS connections (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connection_tools (
    connection_id TEXT PRIMARY KEY,
    tools TEXT NOT NULL,
    checked_at TEXT NOT NULL
);`;

/** A command-line tool as one agent sees it during a run. */
export interface CliTool {
    name: string;
    connection: Connection;
}
/** A Power Automate flow as one agent sees it during a run. */
export interface FlowTool {
    name: string;
    connection: Connection;
}

/** What applying an agent's connections to its spec produced. */
export interface AppliedConnections {
    spec: AgentSpec;
    cliTools: CliTool[];
    flowTools: FlowTool[];
    used: { id: string; name: string; kind: ConnectionKind }[];
    missing: string[];
}

/** Start an MCP server (secrets already filled in) and list its tool names. */
export type McpProbe = (server: McpServerSpec, signal: AbortSignal) => Promise<McpToolInfo[]>;

/**
 * A tool as the MCP server describes it. readOnly and destructive are the server's own hints: shown
 * to people, never used by the guardrails, which go by the connection's rules alone.
 */
export interface McpToolInfo {
    name: string;
    description?: string;
    readOnly?: boolean;
    destructive?: boolean;
}

/**
 * Keys a connection may not take. An MCP connection's key is its server name, and the Copilot
 * runtime switches its own GitHub server off by name unless the spec defines one called that, so
 * a connection named "GitHub MCP server" would keep the unguarded built-in one switched on.
 */
const RESERVED_KEYS = ["github-mcp-server"];

export const cliToolName = (key: string) => `run_${key.replace(/-/g, "_")}`;
export const flowToolName = (key: string) => `flow_${key.replace(/-/g, "_")}`;

/**
 * A flow connection's own verdict on its tool, or null. Its rules are globs on the tool's name, so
 * "*" means this flow. A destructive flow is never allowed by its connection, only by an agent's rule.
 */
export function flowDecision(c: Connection, toolName: string): PolicyDecision | null {
    for (const action of ["deny", "ask", "allow"] as const) {
        if (action === "allow" && c.flow?.effect === "destructive") continue;
        const hit = c.rules[action].find((p) => globToRegExp(p).test(toolName));
        if (hit) return { action, reason: `connection rule "${hit}" → ${action}` };
    }
    return null;
}

export class ConnectionHub {
    constructor(
        private store: Store,
        private bus: Bus,
        readonly options: { dataDir: string; memory?: boolean; probeMcp?: McpProbe },
    ) {
        store.db.exec(SCHEMA);
    }

    list(): Connection[] {
        return (this.store.db.prepare("SELECT * FROM connections ORDER BY created_at").all() as any[]).map(toConnection);
    }
    get(id: string): Connection | undefined {
        const row = this.store.db.prepare("SELECT * FROM connections WHERE id = ? OR key = ?").get(id, id) as any;
        return row ? toConnection(row) : undefined;
    }

    create(input: ConnectionInput): Connection {
        check(input);
        const key = this.uniqueKey(input.name);
        const ts = new Date().toISOString();
        const id = `con_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        this.store.db.prepare("INSERT INTO connections (id, key, data, created_at, updated_at) VALUES (?,?,?,?,?)").run(id, key, JSON.stringify(input), ts, ts);
        this.bus.emit("change", "connections");
        return this.get(id)!;
    }

    update(id: string, input: ConnectionInput): Connection {
        const current = this.get(id);
        if (!current) throw new Error(`Connection ${id} not found`);
        check(input);
        this.store.db.prepare("UPDATE connections SET data = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(input), new Date().toISOString(), current.id);
        this.bus.emit("change", "connections");
        return this.get(current.id)!;
    }

    delete(id: string) {
        const current = this.get(id);
        if (!current) throw new Error(`Connection ${id} not found`);
        this.store.db.prepare("DELETE FROM connections WHERE id = ?").run(current.id);
        this.store.db.prepare("DELETE FROM connection_tools WHERE connection_id = ?").run(current.id);
        this.bus.emit("change", "connections");
    }

    /**
     * An MCP server's tools are only known once it has been started, so the names from the last
     * successful test are kept for people to see without starting it again.
     */
    rememberTools(id: string, tools: McpToolInfo[]) {
        this.store.db.prepare("INSERT INTO connection_tools (connection_id, tools, checked_at) VALUES (?,?,?) ON CONFLICT (connection_id) DO UPDATE SET tools = excluded.tools, checked_at = excluded.checked_at").run(id, JSON.stringify(tools), new Date().toISOString());
        this.bus.emit("change", "connections");
    }
    knownTools(id: string): { tools: McpToolInfo[]; checkedAt: string } | null {
        const row = this.store.db.prepare("SELECT tools, checked_at FROM connection_tools WHERE connection_id = ?").get(id) as { tools: string; checked_at: string } | undefined;
        return row ? { tools: (JSON.parse(row.tools) as (McpToolInfo | string)[]).map((t) => (typeof t === "string" ? { name: t } : t)), checkedAt: row.checked_at } : null;
    }

    /** Agents whose active revision uses a connection. */
    usedBy(id: string) {
        return this.store.listAgents().filter((a) => this.store.getRevision(a.activeRevisionId)?.spec.connections.includes(id));
    }

    /** Where a command-line connection keeps its own files, such as a separate sign-in. */
    home(connection: Pick<Connection, "key">): string {
        const dir = join(this.options.memory ? join(tmpdir(), "foreman-connections") : join(this.options.dataDir, "connections"), connection.key);
        mkdirSync(dir, { recursive: true });
        return dir;
    }

    /** Fill `{{connection_home}}` in a connection's text, e.g. its environment or setup note. */
    localise(connection: Connection, text: string): string {
        return text.includes("{{connection_home}}") ? text.replaceAll("{{connection_home}}", this.home(connection)) : text;
    }

    /**
     * Merge an agent's connections into its spec for one run. The agent's own rules stay first, so
     * a person can still tighten or loosen one agent; the connections' rules follow them.
     */
    apply(spec: AgentSpec): AppliedConnections {
        const out: AgentSpec = { ...spec, tools: [...spec.tools], mcpServers: { ...spec.mcpServers }, policy: { ...spec.policy, rules: [...spec.policy.rules] } };
        const cliTools: CliTool[] = [];
        const flowTools: FlowTool[] = [];
        const used: AppliedConnections["used"] = [];
        const missing: string[] = [];
        const extraRules: PolicyRule[] = [];
        for (const id of spec.connections) {
            const c = this.get(id);
            if (!c) {
                missing.push(id);
                continue;
            }
            used.push({ id: c.id, name: c.name, kind: c.kind });
            if (c.kind === "jira") {
                for (const tool of [...JIRA_READ_TOOLS, ...(c.jira?.writes ? JIRA_WRITE_TOOLS : [])]) if (!out.tools.includes(tool)) out.tools.push(tool);
                extraRules.push(...rulesFor(c.rules, (p) => p, c.name));
            } else if (c.kind === "mcp" && c.mcp) {
                if (!(c.key in out.mcpServers)) out.mcpServers[c.key] = c.mcp;
                // The runtime names an MCP tool `<server>-<tool>`; patterns are written as the tool's own name.
                extraRules.push(...rulesFor(c.rules, (p) => `mcp:${c.key}-${p}`, c.name));
            } else if (c.kind === "cli" && c.cli) {
                cliTools.push({ name: cliToolName(c.key), connection: c });
            } else if (c.kind === "flow" && c.flow) {
                flowTools.push({ name: flowToolName(c.key), connection: c });
            }
        }
        out.policy.rules.push(...extraRules);
        return { spec: out, cliTools, flowTools, used, missing };
    }

    private uniqueKey(name: string) {
        const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "connection";
        let key = base;
        for (let i = 2; this.get(key) || RESERVED_KEYS.includes(key); i++) key = `${base}-${i}`;
        return key;
    }
}

function rulesFor(rules: ConnectionRules, match: (pattern: string) => string, name: string): PolicyRule[] {
    return (["deny", "ask", "allow"] as const).flatMap((action) => rules[action].map((p) => ({ match: match(p), action, note: `From connection “${name}”` })));
}

function check(input: ConnectionInput) {
    if (input.kind === "mcp" && !input.mcp) throw new Error("An MCP connection needs its server settings (mcp)");
    if (input.kind === "cli" && !input.cli) throw new Error("A command-line connection needs its program (cli.command)");
    if (input.kind === "flow" && !input.flow) throw new Error("A flow connection needs the flow's settings (flow.urlSecret: the stored secret holding its address)");
}

function toConnection(row: any): Connection {
    return { ...ConnectionInput.parse(JSON.parse(row.data)), id: row.id, key: row.key, createdAt: row.created_at, updatedAt: row.updated_at };
}
