import { AgentSpec, CONNECTION_PRESETS, ConnectionInput, loadSamples, type createForeman } from "@foreman/core";

type Foreman = ReturnType<typeof createForeman>;

/**
 * Demo mode: the sample agents and routing rules, the mock Jira filing tickets on its own and the
 * practice Power Platform tenant — so the work board is alive without Copilot, Jira, Teams or a tenant.
 * Stories are deliberately left unrouted so the inbox has something in it.
 */
export function startDemo(foreman: Foreman): () => void {
    loadSamples(foreman, "system:demo");
    // The demo is for looking around; the getting-started checklist is for a real install.
    foreman.store.setSetting("setup.hidden", true);
    // Connections to look at: Jira, which works against the mock, and two command lines whose
    // Test button shows whether the program is installed here.
    const demoConnections: { preset: string; name: string; values: Record<string, string | boolean>; rules?: { allow: string[]; ask: string[]; deny: string[] } }[] = [
        { preset: "jira", name: "Jira", values: { writes: true } },
        { preset: "azure-cli", name: "Azure CLI", values: { ownSignIn: true } },
        { preset: "custom-cli", name: "Git (read only)", values: { command: "git", testArgs: "--version" }, rules: { allow: ["git --version", "git status", "git log", "git diff", "git show"], ask: [], deny: ["git push", "git reset", "git clean"] } },
    ];
    for (const d of demoConnections) {
        const preset = CONNECTION_PRESETS.find((p) => p.id === d.preset);
        if (!preset) continue;
        const built = preset.build(d.values);
        foreman.connections.create(ConnectionInput.parse({ ...built, rules: d.rules ?? built.rules, name: d.name, kind: preset.kind, preset: preset.id }));
    }
    foreman.notify.configure({ agingMinutes: 2 });
    foreman.work.updateSettings({ enabled: true, pollSeconds: 30, wipPerAgent: 2, writeBack: { enabled: true, statusStarted: "In Progress", statusReview: "In Review", statusDone: "Done" } });
    foreman.mockJira.setGenerator(5);
    // Lifecycle operations in the practice tenant take a few seconds, so their progress can be watched.
    foreman.powerPlatform.mock.opDelayMs = 4000;
    // New mock tickets announce themselves by webhook, so they appear at once rather than on the next poll.
    foreman.mockJira.webhookUrl = foreman.work.webhookUrl();
    void foreman.work.poll().catch(() => {});
    // One batch to watch: the documentation tickets, tracked as a single job. It is created a
    // moment after start because the mock Jira is served by this same process.
    const batch = setTimeout(() => void foreman.batches.create({ name: "Docs catch-up", jql: "project = DOC" }).catch(() => {}), 2500);
    // Approvals and questions go to a practice Power Automate flow, whose cards can be answered in the Teams preview.
    const { url } = foreman.flows.mock.create({ name: "Foreman – notify and ask", kind: "teams", channel: "Approvals (flow)" });
    const approvals = foreman.notify.createChannel({ name: "Approvals (Power Automate)", kind: "teams_flow", webhookUrl: url });
    foreman.notify.createRule({ name: "Decide in Teams", events: ["approval_needed", "question_asked"], channelId: approvals.id });
    // A second practice flow agents call themselves, through a connection, to post to Teams.
    const announce = foreman.flows.mock.create({ name: "Foreman – post for agents", kind: "teams", channel: "Announcements (flow)" });
    foreman.vault.set("demo-teams-post-url", announce.url, "Address of the demo's practice flow for agent posts");
    const post = CONNECTION_PRESETS.find((p) => p.id === "teams-post")!;
    const poster = foreman.connections.create(ConnectionInput.parse({ ...post.build({ url: "demo-teams-post-url", entra: false }), name: "Post to Teams", kind: post.kind, preset: post.id }));
    foreman.store.createAgent({ name: "Teams announcer", description: "Posts a short update to Teams through a Power Automate flow it calls as a tool.", spec: AgentSpec.parse({ instructions: "Post a one-line summary of the task to Teams with the Post to Teams tool.", connections: [poster.id] }), note: "Demo agent", actor: "system:demo" });
    return () => {
        clearTimeout(batch);
        foreman.mockJira.setGenerator(0);
    };
}
