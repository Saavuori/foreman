import { hashString } from "../util/rng.ts";
import { toolFamily, type ToolFamily } from "./tools.ts";

/**
 * The service catalog: which building a tool call visits, what the worker carries, and how to name the errand.
 *
 * Every tool call is classified into a service. Known services (Jira, Microsoft Learn, Power Platform, Teams, …)
 * have their own building. Any other MCP server gets a generic portal with its name on the sign, so new tools
 * show up in town without code changes. To add or restyle a service, add an entry to CATALOG.
 */

export type Prop =
    | "none"
    | "book"
    | "lantern"
    | "ore"
    | "gear"
    | "plank"
    | "parcel"
    | "envelope"
    | "scroll"
    | "crate"
    | "note"
    | "flag"
    | "box"
    | "ticket"
    | "shield"
    | "letter";

export type SiteStyle =
    | "library"
    | "mine"
    | "forge"
    | "proving"
    | "harbor"
    | "warehouse"
    | "ticket-office"
    | "academy"
    | "power-station"
    | "message-tower"
    | "post-office"
    | "portal";

/** Where a worker goes for this service: a building on the outer ring, the agent's own scaffold, the quest board, or nowhere. */
export type Venue = "site" | "scaffold" | "board" | "none";

export interface ServiceDef {
    id: string;
    name: string;
    color: number;
    venue: Venue;
    style?: SiteStyle;
    /** Matched against the tool name split into lowercase words (server and tool), e.g. "atlassian get jira issue". */
    match?: RegExp;
    /** Prop brought back from a fetch (get / list / search…). */
    fetch: Prop;
    /** Prop carried there for a delivery (send / create / comment…). */
    deliver: Prop;
    /** Something leaves the site when a delivery completes (a paper plane for messages). */
    sendOff?: boolean;
}

/** External services, most specific first. */
export const CATALOG: ServiceDef[] = [
    // Confluence before Jira: the mcp-atlassian server serves both, and its Confluence tools say so.
    { id: "confluence", name: "Confluence", color: 0x1868db, venue: "site", style: "library", match: /\bconfluence\b/, fetch: "book", deliver: "note" },
    { id: "jira", name: "Jira", color: 0x2f6fde, venue: "site", style: "ticket-office", match: /\b(jira|atlassian)\b/, fetch: "ticket", deliver: "ticket" },
    {
        id: "learn",
        name: "Microsoft Learn",
        color: 0x2b9bd8,
        venue: "site",
        style: "academy",
        match: /\b(microsoft ?learn|ms ?learn|microsoft (docs|code sample))\b/,
        fetch: "book",
        deliver: "book",
    },
    {
        id: "power",
        name: "Power Platform",
        color: 0x8a4fd0,
        venue: "site",
        style: "power-station",
        // Foreman's own Power Platform tools are pp_*; its CLI connection runs pac.
        match: /\b(power ?platform|dataverse|power ?apps|power ?automate|dlp|pp|pac)\b/,
        fetch: "shield",
        deliver: "gear",
    },
    {
        id: "teams",
        name: "Teams",
        color: 0x5b5fc7,
        venue: "site",
        style: "message-tower",
        match: /\b(ms ?teams|teams)\b/,
        fetch: "letter",
        deliver: "letter",
        sendOff: true,
    },
    {
        id: "mail",
        name: "Mail",
        color: 0xd6453d,
        venue: "site",
        style: "post-office",
        match: /\b(outlook|gmail|mail|email|smtp)\b/,
        fetch: "envelope",
        deliver: "envelope",
        sendOff: true,
    },
    { id: "github", name: "GitHub", color: 0x3a3f47, venue: "site", style: "portal", match: /\bgithub\b/, fetch: "box", deliver: "box" },
    { id: "azure", name: "Azure", color: 0x0078d4, venue: "site", style: "portal", match: /\b(azure|az)\b/, fetch: "box", deliver: "gear" },
    // Foreman's tools that every agent has: progress goes up on the quest board; a question is shown
    // through the run's question events (the agent waits on a person), so it sends no worker.
    { id: "progress", name: "Progress reports", color: 0xe0b23c, venue: "board", match: /^report progress$/, fetch: "none", deliver: "note" },
    { id: "questions", name: "Questions to a person", color: 0xf2a900, venue: "none", match: /^ask for info$/, fetch: "none", deliver: "none" },
];

/** Built-in agent tools (Claude Code style), used when no catalog entry matches. */
export const BUILTIN: Record<ToolFamily, ServiceDef> = {
    read: { id: "files", name: "Files (Read)", color: 0x6d8fb3, venue: "site", style: "library", fetch: "book", deliver: "book" },
    search: { id: "search", name: "Code search", color: 0x8d8a86, venue: "site", style: "mine", fetch: "lantern", deliver: "lantern" },
    bash: { id: "shell", name: "Shell", color: 0xb5523b, venue: "site", style: "forge", fetch: "gear", deliver: "gear" },
    test: { id: "tests", name: "Tests", color: 0x4fb07a, venue: "site", style: "proving", fetch: "flag", deliver: "flag" },
    web: { id: "web", name: "Web", color: 0xf2c14e, venue: "site", style: "harbor", fetch: "parcel", deliver: "parcel" },
    other: { id: "other", name: "Other tools", color: 0xc8b79a, venue: "site", style: "warehouse", fetch: "box", deliver: "box" },
    mcp: { id: "mcp", name: "MCP", color: 0x8c6bc4, venue: "site", style: "portal", fetch: "envelope", deliver: "envelope" },
    edit: { id: "edit", name: "File edits", color: 0xc9935a, venue: "scaffold", fetch: "none", deliver: "plank" },
    plan: { id: "plan", name: "Plan (todo list)", color: 0xe0b23c, venue: "board", fetch: "none", deliver: "note" },
    delegate: { id: "delegate", name: "Delegation", color: 0x2b2a3a, venue: "none", fetch: "none", deliver: "none" },
};

const PORTAL_COLORS = [0x3cc6c0, 0xf06aa8, 0x7a8be0, 0xa3c94a, 0xf08a3c, 0x8c6bc4];

export interface CallInfo {
    service: ServiceDef;
    /** fetch: go empty-handed, come back with something. deliver: carry something there, come back empty. */
    mode: "fetch" | "deliver";
    /** Short human action, e.g. "get issue". */
    action: string;
    /** The most telling input value, e.g. "HR-142" or "Contoso-Prod". */
    detail?: string;
}

const DELIVER_VERBS = new Set([
    "send",
    "post",
    "create",
    "add",
    "update",
    "transition",
    "comment",
    "notify",
    "write",
    "set",
    "publish",
    "assign",
    "upload",
    "reply",
    "edit",
    "delete",
    "move",
    "put",
    "patch",
    "submit",
    "approve",
    "close",
    "resolve",
    "grant",
    "revoke",
    "reset",
    "restore",
    "copy",
    "backup",
    "subtask",
]);

const ACRONYMS = new Set(["dlp", "jql", "url", "api", "id", "mcp", "pr", "ci", "sql"]);

/** Words that just repeat the service name and make errand tags longer. */
const NOISE = new Set([
    "jira",
    "microsoft",
    "teams",
    "ms",
    "power",
    "platform",
    "powerplatform",
    "using",
    "mcp",
    "atlassian",
    "learn",
    "tool",
    "pp",
    "run",
    "cli",
    "confluence",
    "azure",
    "az",
]);

/** Verbs that only read. A tool whose first meaningful word is one of these is a fetch, whatever follows. */
const FETCH_VERBS = new Set(["get", "list", "search", "fetch", "read", "query", "find", "show", "describe", "check", "lookup", "view"]);

const DETAIL_KEYS = [
    "issueKey",
    "issue_key",
    "key",
    "ticket",
    "environment",
    "environmentName",
    "environment_name",
    "environmentId",
    "environment_id",
    "channel",
    "channelName",
    "channel_name",
    "team",
    "to",
    "recipient",
    "subject",
    "title",
    "query",
    "q",
    "question",
    "jql",
    "url",
    "file_path",
    "path",
    "pattern",
    "command",
    "id",
    "name",
];

/** Split a tool identifier into lowercase words: "mcp__Microsoft_Learn__microsoft_docs_search" → ["microsoft","learn","microsoft","docs","search"]. */
export function words(s: string): string[] {
    return s
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_\-.:/]+/g, " ")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
}

export function parseMcp(tool: string): { server: string; name: string } | undefined {
    if (!tool.startsWith("mcp__")) return undefined;
    const [, server = "", ...rest] = tool.split("__");
    return { server, name: rest.join("__") || server };
}

const dynamicCache = new Map<string, ServiceDef>();

function dynamicService(server: string): ServiceDef {
    const id = `mcp:${server.toLowerCase()}`;
    let s = dynamicCache.get(id);
    if (!s) {
        const name = words(server)
            .map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w[0]!.toUpperCase() + w.slice(1)))
            .join(" ");
        s = { id, name, color: PORTAL_COLORS[hashString(id) % PORTAL_COLORS.length]!, venue: "site", style: "portal", fetch: "envelope", deliver: "envelope" };
        dynamicCache.set(id, s);
    }
    return s;
}

export function classify(tool: string, input?: unknown): CallInfo {
    const mcp = parseMcp(tool);
    const toolWords = words(mcp ? mcp.name : tool);
    const haystack = [...(mcp ? words(mcp.server) : []), ...toolWords].join(" ");

    let service = CATALOG.find((s) => s.match?.test(haystack));
    if (!service) {
        const family = toolFamily(tool, input);
        service = family === "mcp" && mcp ? dynamicService(mcp.server) : BUILTIN[family];
    }

    // The verb is often not the first word (jira_add_comment, pp_env_create), so skip service words first.
    const meaningful = toolWords.filter((w) => !NOISE.has(w));
    const writes = !FETCH_VERBS.has(meaningful[0] ?? "") && meaningful.some((w) => DELIVER_VERBS.has(w));
    const mode: CallInfo["mode"] = service.venue === "scaffold" || service.venue === "board" || writes ? "deliver" : "fetch";
    return { service, mode, action: actionFor(tool, toolWords, !!mcp), detail: detailOf(input) };
}

function actionFor(tool: string, toolWords: string[], isMcp: boolean): string {
    if (!isMcp && !/[_\s]/.test(tool) && toolWords.length <= 2) return tool;
    const filtered = toolWords.filter((w) => !NOISE.has(w));
    const kept = filtered.length ? filtered : toolWords;
    const text = kept.map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w)).join(" ");
    return text.length > 30 ? `${text.slice(0, 29)}…` : text;
}

function detailOf(input: unknown): string | undefined {
    if (!input || typeof input !== "object") return undefined;
    const rec = input as Record<string, unknown>;
    for (const k of DETAIL_KEYS) {
        const v = rec[k];
        if (typeof v === "string" && v.trim()) {
            let s = v.trim();
            if (k === "url") s = s.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
            if (k === "file_path" || k === "path") s = s.split("/").pop() ?? s;
            return s.length > 26 ? `${s.slice(0, 25)}…` : s;
        }
        if (typeof v === "number") return String(v);
    }
    return undefined;
}
