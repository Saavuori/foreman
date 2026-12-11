import { useEffect, useState } from "react";
import { rpc, useRpc } from "../api.ts";
import { CopyButton, ErrorBanner, Field, Lamp, relTime, Segmented, useAction } from "../ui.tsx";

/**
 * Everything about reaching Jira: the site and sign-in, the intake filter, what Foreman writes back
 * to tickets, the webhook for instant pickup and, while it is in use, the built-in mock Jira.
 * Routing rules stay on the Work page: they decide which agent, not how Jira is reached.
 */
export function JiraSettings() {
    const settings = useRpc<any>("jira.settings", {}, ["work"]);
    const hook = useRpc<any>("jira.webhook", {}, ["work"]);
    const jira = settings.data;
    const { busy, run } = useAction();
    const [form, setForm] = useState<any>(null);
    const [summary, setSummary] = useState("");
    const [labels, setLabels] = useState("foreman");
    const [conn, setConn] = useState<any>(null);
    const [wb, setWb] = useState<any>(null);
    const [test, setTest] = useState<{ ok: boolean; detail: string } | null>(null);
    useEffect(() => {
        if (jira && !form) setForm({ jql: jira.jql, pollSeconds: jira.pollSeconds, wipPerAgent: jira.wipPerAgent, maxAttempts: jira.maxAttempts });
        if (jira && !conn) setConn({ baseUrl: jira.usingMock ? "" : jira.baseUrl, flavor: jira.flavor, type: jira.auth.type, email: jira.auth.email, token: "" });
        if (jira && !wb) setWb(jira.writeBack);
    }, [jira, form, conn, wb]);

    const saveConnection = async (e: React.FormEvent) => {
        e.preventDefault();
        setTest(null);
        const secretName = jira.auth.secretName || "jira-token";
        const ok = await run(async () => {
            // The token goes to the vault first; the connection only ever holds its name.
            if (conn.type !== "none" && conn.token) await rpc("secrets.set", { name: secretName, secretValue: conn.token, description: "Jira token" });
            await rpc("jira.configure", { baseUrl: conn.baseUrl.trim(), flavor: conn.flavor, auth: { type: conn.type, email: conn.email.trim(), ...(conn.type !== "none" ? { secretName } : {}) } });
            return true;
        }, "Connection saved");
        if (!ok) return;
        setConn({ ...conn, token: "" });
        setTest(await rpc<any>("jira.test").catch((err) => ({ ok: false, detail: String(err.message ?? err) })));
    };
    const saveWriteBack = (patch: any) => {
        const next = { ...wb, ...patch };
        setWb(next);
        return run(() => rpc("jira.configure", { writeBack: next }));
    };

    return (
        <>
            <ErrorBanner error={settings.error} />
            <div className="split halves">
                <div className="stack">
                    <div className="card">
                        <div className="card-head">
                            <h3>Jira connection</h3>
                            <span className="grow" />
                            {jira ? <span className="tag">{jira.usingMock ? "Built-in mock" : jira.flavor === "datacenter" ? "Data Center" : "Jira Cloud"}</span> : null}
                        </div>
                        {conn && jira ? (
                            <form data-settings className="card-body stack" onSubmit={saveConnection}>
                                <Field label="Jira site" hint="Leave empty to use the built-in mock Jira.">
                                    <input className="input code" value={conn.baseUrl} onChange={(e) => setConn({ ...conn, baseUrl: e.target.value, type: !conn.baseUrl && jira.usingMock && conn.type === "none" ? "basic" : conn.type })} placeholder="https://your-team.atlassian.net" />
                                </Field>
                                {conn.baseUrl.trim() ? (
                                    <>
                                        <div className="field">
                                            <span className="label">Kind of site</span>
                                            <Segmented label="Kind of site" value={conn.flavor} onChange={(flavor) => setConn({ ...conn, flavor, type: flavor === "datacenter" && conn.type === "basic" ? "bearer" : conn.type })} options={[{ value: "cloud", label: "Jira Cloud" }, { value: "datacenter", label: "Data Center" }]} />
                                        </div>
                                        <div className="field">
                                            <span className="label">Sign in with</span>
                                            <Segmented label="Sign in with" value={conn.type} onChange={(type) => setConn({ ...conn, type })} options={[{ value: "basic", label: "Email + API token" }, { value: "bearer", label: "Access token" }, { value: "none", label: "Nothing" }]} />
                                        </div>
                                        {conn.type === "basic" ? (
                                            <Field label="Account email">
                                                <input className="input" type="email" value={conn.email} onChange={(e) => setConn({ ...conn, email: e.target.value })} placeholder="foreman-bot@your-company.com" required />
                                            </Field>
                                        ) : null}
                                        {conn.type !== "none" ? (
                                            <Field label={conn.type === "basic" ? "API token" : "Personal access token"} hint={jira.auth.secretName && jira.tokenStored ? `A token is stored as “${jira.auth.secretName}”. Type a new one only to replace it.` : "Stored encrypted under Secrets. It is never shown again."}>
                                                <input className="input code" type="password" value={conn.token} onChange={(e) => setConn({ ...conn, token: e.target.value })} placeholder={jira.auth.secretName && jira.tokenStored ? "••••••••  (stored)" : ""} required={!(jira.auth.secretName && jira.tokenStored)} autoComplete="new-password" />
                                            </Field>
                                        ) : null}
                                    </>
                                ) : null}
                                <div className="row">
                                    <button className="btn primary" disabled={busy}>
                                        Save and test
                                    </button>
                                    <button data-edit type="button" className="btn" disabled={busy} onClick={async () => setTest((await run(() => rpc<any>("jira.test"))) ?? null)}>
                                        Test
                                    </button>
                                </div>
                                {test ? <div className={`banner ${test.ok ? "" : "error"}`}>{test.detail}</div> : null}
                            </form>
                        ) : null}
                    </div>


                    <div className="card">
                        <div className="card-head">
                            <h3>Jira intake</h3>
                            <span className="grow" />
                            {jira ? <Lamp status={jira.enabled ? (jira.lastPoll && !jira.lastPoll.ok ? "error" : "ok") : "idle"} bare /> : null}
                        </div>
                        {form && jira ? (
                            <form
                                data-settings
                                className="card-body stack"
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    void run(() => rpc("jira.configure", { ...form, pollSeconds: Number(form.pollSeconds), wipPerAgent: Number(form.wipPerAgent), maxAttempts: Number(form.maxAttempts) }), "Intake settings saved");
                                }}
                            >
                                <Field label="Take tickets matching" hint="JQL. Keep it an explicit opt-in, such as a label or a bot assignee.">
                                    <textarea className="input code" rows={2} value={form.jql} onChange={(e) => setForm({ ...form, jql: e.target.value })} />
                                </Field>
                                <div className="cols" style={{ gridTemplateColumns: "1fr 1fr 1fr" }}>
                                    <Field label="Check every (s)">
                                        <input className="input code" type="number" min={2} value={form.pollSeconds} onChange={(e) => setForm({ ...form, pollSeconds: e.target.value })} />
                                    </Field>
                                    <Field label="At once per agent">
                                        <input className="input code" type="number" min={1} value={form.wipPerAgent} onChange={(e) => setForm({ ...form, wipPerAgent: e.target.value })} />
                                    </Field>
                                    <Field label="Max attempts">
                                        <input className="input code" type="number" min={1} value={form.maxAttempts} onChange={(e) => setForm({ ...form, maxAttempts: e.target.value })} />
                                    </Field>
                                </div>
                                <div className="row">
                                    <button className="btn primary" disabled={busy}>
                                        Save
                                    </button>
                                    <button data-edit type="button" className={`btn ${jira.enabled ? "" : "hivis"}`} disabled={busy} onClick={() => run(() => rpc("jira.configure", { enabled: !jira.enabled }), jira.enabled ? "Intake paused" : "Intake on")}>
                                        {jira.enabled ? "Pause intake" : "Turn intake on"}
                                    </button>
                                </div>
                                <span className="hint">{jira.lastPoll ? `Last check ${relTime(jira.lastPoll.at)}: ${jira.lastPoll.detail}` : "Not checked yet."}</span>
                            </form>
                        ) : null}
                    </div>

                </div>
                <div className="stack">
                    <div className="card">
                        <div className="card-head">
                            <h3>Updates to tickets</h3>
                            <span className="grow" />
                            {wb ? (
                                <button data-edit className={`btn sm ${wb.enabled ? "" : "hivis"}`} disabled={busy} onClick={() => saveWriteBack({ enabled: !wb.enabled })}>
                                    {wb.enabled ? "Turn off" : "Turn on"}
                                </button>
                            ) : null}
                        </div>
                        {wb && jira ? (
                            <div className="card-body stack">
                                <span className="hint">{wb.enabled ? "Foreman comments on each ticket and moves its status as work progresses." : "Off: Foreman reads tickets but writes nothing to Jira itself. Agents with Jira tools can still act, within their guardrails."}</span>
                                <div className="field">
                                    <span className="label">Comment when</span>
                                    <div className="row wrap" style={{ gap: 6 }}>
                                        {([["commentOnStart", "work starts"], ["commentOnQuestion", "an agent asks"], ["commentOnDone", "it finishes"], ["commentOnFailed", "it fails"]] as const).map(([key, label]) => (
                                            <button data-settings key={key} type="button" className="chip" aria-pressed={wb[key]} disabled={busy} onClick={() => saveWriteBack({ [key]: !wb[key] })}>
                                                {label}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                                <form
                                    data-settings
                                    className="stack"
                                    onSubmit={(e) => {
                                        e.preventDefault();
                                        void run(() => rpc("jira.configure", { writeBack: wb }), "Saved");
                                    }}
                                >
                                    <div className="cols" style={{ gridTemplateColumns: "1fr 1fr" }}>
                                        {([["statusStarted", "When work starts"], ["statusReview", "Ready for review"], ["statusDone", "When done"], ["statusFailed", "When it fails"]] as const).map(([key, label]) => (
                                            <Field key={key} label={label}>
                                                <input className="input" value={wb[key]} onChange={(e) => setWb({ ...wb, [key]: e.target.value })} placeholder="leave status alone" />
                                            </Field>
                                        ))}
                                    </div>
                                    <span className="hint">Status names as they appear in your Jira workflow, e.g. In Progress. Empty leaves the status alone.</span>
                                    <div>
                                        <button className="btn" disabled={busy}>
                                            Save statuses
                                        </button>
                                    </div>
                                </form>
                                {jira.recentWriteBacks.length ? (
                                    <div className="field">
                                        <span className="label">Recent updates</span>
                                        <div className="wb-log">
                                            {jira.recentWriteBacks.slice(0, 8).map((w: any, i: number) => (
                                                <div key={i} className={w.ok ? "" : "bad"} title={w.detail}>
                                                    <Lamp status={w.ok ? "ok" : "error"} bare />
                                                    <span className="mono">{w.key}</span>
                                                    <span className="truncate grow">{w.detail}</span>
                                                    <span className="mono muted">{relTime(w.at).replace(" ago", "")}</span>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                ) : null}
                            </div>
                        ) : null}
                    </div>


                    {hook.data ? (
                        <div className="card">
                            <div className="card-head">
                                <h3>Instant pickup</h3>
                                <span className="grow" />
                                <span className="muted" style={{ fontSize: 12.5 }}>
                                    {hook.data.received ? `${hook.data.received} call${hook.data.received === 1 ? "" : "s"}, last ${relTime(hook.data.lastReceivedAt)}` : "Not called yet"}
                                </span>
                            </div>
                            <div className="card-body stack">
                                <span className="hint">Give this address to Jira as a webhook (or an Automation rule's “Send web request”) for issue created and updated. Each call makes Foreman check Jira at once instead of at the next poll; the filter above still decides what is taken. Jira must be able to reach Foreman.</span>
                                <div className="row" style={{ gap: 8 }}>
                                    {hook.data.url ? (
                                        <>
                                            <code className="mono truncate grow" style={{ fontSize: 12.5 }} title="The end of the address is a secret">
                                                {hook.data.url.replace(/[^/]+$/, (s: string) => `••••${s.slice(-4)}`)}
                                            </code>
                                            <CopyButton text={hook.data.url} label="Copy address" />
                                        </>
                                    ) : (
                                        <span className="muted grow">The address contains a secret, so only Foreman editors can see it.</span>
                                    )}
                                    <button data-edit className="btn sm ghost danger" disabled={busy} onClick={() => confirm("Make a new address? The current one stops working at once, so Jira must be given the new one.") && run(() => rpc("jira.rotate_webhook").then(hook.reload), "New address made")}>
                                        Replace
                                    </button>
                                </div>
                                {jira?.usingMock ? (
                                    <label className="row" style={{ gap: 8 }}>
                                        <input type="checkbox" checked={hook.data.mockSendsWebhooks} disabled={busy} onChange={(e) => run(() => rpc("mockjira.webhooks", { enabled: e.target.checked }).then(hook.reload))} />
                                        <span>Mock Jira calls this address whenever a ticket is filed</span>
                                    </label>
                                ) : null}
                            </div>
                        </div>
                    ) : null}


                    {jira?.usingMock ? (
                        <div className="card">
                            <div className="card-head">
                                <h3>Mock Jira</h3>
                                <span className="muted" style={{ fontSize: 12.5 }}>
                                    {jira.mock.issues} tickets
                                </span>
                            </div>
                            <form
                                data-settings
                                className="card-body stack"
                                onSubmit={async (e) => {
                                    e.preventDefault();
                                    const out = await run(() => rpc<any>("mockjira.create_issue", { summary: summary.trim() || undefined, labels: labels.split(/[\s,]+/).filter(Boolean) }));
                                    if (out) (setSummary(""), void run(() => rpc("work.sync"), `Filed ${out.key}`));
                                }}
                            >
                                <Field label="File a ticket" hint="Leave the title empty for a generated one.">
                                    <input className="input" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="Checkout fails for carts over 99 items" />
                                </Field>
                                <Field label="Labels" hint="Add mock:needs-approval, mock:asks-question, mock:flaky, mock:slow, mock:tool-failure or mock:sub-agents to choose how the mock agent behaves.">
                                    <input className="input code" value={labels} onChange={(e) => setLabels(e.target.value)} />
                                </Field>
                                <div>
                                    <button className="btn" disabled={busy}>
                                        File ticket
                                    </button>
                                </div>
                                <div className="field">
                                    <span className="label">New tickets on their own</span>
                                    <Segmented label="Ticket generator rate" value={String(jira.mock.generatorPerMinute)} onChange={(v) => void run(() => rpc("mockjira.generator", { perMinute: Number(v) }))} options={[{ value: "0", label: "Off" }, { value: "2", label: "2 / min" }, { value: "5", label: "5 / min" }, { value: "12", label: "12 / min" }]} />
                                </div>
                            </form>
                        </div>
                    ) : null}
                </div>
            </div>
        </>
    );
}
