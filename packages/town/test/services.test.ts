import { describe, expect, it } from "vitest";
import { classify, parseMcp, words } from "../src/world/services.ts";

describe("service classification", () => {
    it("splits tool identifiers into words", () => {
        expect(words("mcp__Microsoft_Learn__microsoft_docs_search")).toEqual(["mcp", "microsoft", "learn", "microsoft", "docs", "search"]);
        expect(words("getJiraIssue")).toEqual(["get", "jira", "issue"]);
        expect(parseMcp("mcp__teams__send_channel_message")).toEqual({ server: "teams", name: "send_channel_message" });
        expect(parseMcp("Read")).toBeUndefined();
    });

    it("recognizes Jira, Microsoft Learn, Power Platform and Teams", () => {
        const jira = classify("mcp__atlassian__getJiraIssue", { issueKey: "HR-142" });
        expect(jira).toMatchObject({ mode: "fetch", action: "get issue", detail: "HR-142" });
        expect(jira.service.id).toBe("jira");

        const learn = classify("mcp__Microsoft_Learn__microsoft_docs_search", { query: "DLP connector classification" });
        expect(learn.service.id).toBe("learn");
        expect(learn).toMatchObject({ mode: "fetch", action: "docs search" });

        const dlp = classify("mcp__powerplatform__get_environment_dlp_policies", { environment: "Contoso-Prod" });
        expect(dlp.service.id).toBe("power");
        expect(dlp).toMatchObject({ mode: "fetch", detail: "Contoso-Prod" });
        expect(dlp.action).toContain("DLP");

        const teams = classify("mcp__teams__send_channel_message", { channel: "IT Ops" });
        expect(teams.service.id).toBe("teams");
        expect(teams).toMatchObject({ mode: "deliver", action: "send channel message", detail: "IT Ops" });
    });

    it("recognizes services by name even outside MCP naming", () => {
        expect(classify("send_teams_message").service.id).toBe("teams");
        expect(classify("JiraCreateIssue").service.id).toBe("jira");
        expect(classify("get_dlp_policy").service.id).toBe("power");
    });

    it("treats write-style verbs as deliveries", () => {
        expect(classify("mcp__atlassian__addCommentToJiraIssue").mode).toBe("deliver");
        expect(classify("mcp__atlassian__transitionJiraIssue").mode).toBe("deliver");
        expect(classify("mcp__atlassian__searchJiraIssuesUsingJql").mode).toBe("fetch");
    });

    it("gives unknown MCP servers their own portal", () => {
        const a = classify("mcp__servicenow__get_incident", { id: "INC0012" });
        expect(a.service).toMatchObject({ id: "mcp:servicenow", name: "Servicenow", style: "portal", venue: "site" });
        expect(a.detail).toBe("INC0012");
        expect(classify("mcp__servicenow__list_incidents").service).toBe(a.service);
    });

    it("falls back to built-in tool families", () => {
        expect(classify("Read", { file_path: "src/auth/session.ts" })).toMatchObject({ action: "Read", detail: "session.ts" });
        expect(classify("Read").service.id).toBe("files");
        expect(classify("Bash", { command: "npm test" }).service.id).toBe("tests");
        expect(classify("Edit").service.venue).toBe("scaffold");
        expect(classify("TodoWrite").service.venue).toBe("board");
        expect(classify("Task").service.venue).toBe("none");
        expect(classify("SomethingElse").service.id).toBe("other");
    });

    it("recognizes Foreman's own tool names", () => {
        expect(classify("jira_get_issue", { key: "PLAT-12" })).toMatchObject({ mode: "fetch", action: "get issue", detail: "PLAT-12" });
        expect(classify("jira_get_issue").service.id).toBe("jira");
        expect(classify("jira_add_comment").mode).toBe("deliver");
        expect(classify("jira_transition").mode).toBe("deliver");
        expect(classify("jira_create_subtask").mode).toBe("deliver");
        expect(classify("jira_search").mode).toBe("fetch");
        expect(classify("pp_env_list").service.id).toBe("power");
        expect(classify("pp_env_list").mode).toBe("fetch");
        expect(classify("pp_env_backup").mode).toBe("deliver");
        expect(classify("pp_access_grant").mode).toBe("deliver");
        expect(classify("run_power_platform_cli").service.id).toBe("power");
        expect(classify("run_azure_cli").service.id).toBe("azure");
        expect(classify("mcp__confluence__confluence_search").service.id).toBe("confluence");
        expect(classify("mcp__atlassian__confluence_get_page").service.id).toBe("confluence");
        expect(classify("report_progress").service.venue).toBe("board");
        expect(classify("ask_for_info").service.venue).toBe("none");
    });

    it("recognizes the Copilot CLI's built-in tools", () => {
        expect(classify("view", { path: "src/billing/invoice.ts" })).toMatchObject({ action: "view", detail: "invoice.ts" });
        expect(classify("view").service.id).toBe("files");
        expect(classify("grep").service.id).toBe("search");
        expect(classify("edit").service.venue).toBe("scaffold");
        expect(classify("bash", { command: "npm test" }).service.id).toBe("tests");
    });

    it("keeps tags short", () => {
        const c = classify("mcp__powerplatform__get_environment_data_loss_prevention_policies_for_tenant", { query: "x".repeat(80) });
        expect(c.action.length).toBeLessThanOrEqual(30);
        expect(c.detail!.length).toBeLessThanOrEqual(26);
    });
});
