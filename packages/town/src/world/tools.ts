/**
 * Tool families decide where a worker goes and what it carries back.
 * Unknown tools fall back to `other` (the warehouse), so new tools never break the world.
 */
export type ToolFamily = "read" | "search" | "edit" | "bash" | "test" | "web" | "mcp" | "plan" | "delegate" | "other";

const BY_NAME: Record<string, ToolFamily> = {
    Read: "read",
    NotebookRead: "read",
    Grep: "search",
    Glob: "search",
    LS: "search",
    Edit: "edit",
    MultiEdit: "edit",
    Write: "edit",
    NotebookEdit: "edit",
    Bash: "bash",
    BashOutput: "bash",
    KillShell: "bash",
    WebFetch: "web",
    WebSearch: "web",
    TodoWrite: "plan",
    Task: "delegate",
    Agent: "delegate",
    // The Copilot CLI's built-in tools, as Foreman's Copilot and mock runtimes name them.
    view: "read",
    read: "read",
    grep: "search",
    glob: "search",
    edit: "edit",
    create: "edit",
    str_replace: "edit",
    write: "edit",
    bash: "bash",
    shell: "bash",
    powershell: "bash",
    web_fetch: "web",
    fetch: "web",
};

const TEST_COMMAND = /\b(test|tests|vitest|jest|pytest|mocha|playwright|go test|cargo test)\b/;

export function toolFamily(tool: string, input?: unknown): ToolFamily {
    if (tool.startsWith("mcp__")) return "mcp";
    const family = BY_NAME[tool] ?? "other";
    if (family === "bash" && isTestCommand(input)) return "test";
    return family;
}

function isTestCommand(input: unknown): boolean {
    if (!input || typeof input !== "object") return false;
    const command = (input as { command?: unknown }).command;
    return typeof command === "string" && TEST_COMMAND.test(command);
}
