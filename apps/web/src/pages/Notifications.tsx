import { useEffect, useState } from "react";
import { go, rpc, useRpc } from "../api.ts";
import { Empty, ErrorBanner, Field, Lamp, relTime, Segmented, useAction, useTick } from "../ui.tsx";

type View = "inbox" | "teams" | "setup" | "log";
const SEVERITY_LAMP: Record<string, string> = { info: "running", success: "ok", warning: "pending", error: "error" };
const KIND_LABEL: Record<string, string> = { teams_flow: "Teams (Power Automate)", teams: "Teams webhook", mock_teams: "Teams preview", webhook: "Webhook" };
const ASK_LAMP: Record<string, string> = { waiting: "pending", deciding: "running", decided: "ok", settled: "idle", refused: "error", timed_out: "idle", failed: "error" };
const ASK_LABEL: Record<string, string> = { waiting: "Waiting in Teams", deciding: "Recording", decided: "Decided in Teams", settled: "Settled elsewhere", refused: "Refused", timed_out: "Nobody answered", failed: "Failed" };

// ── A small Adaptive Card renderer: just the elements Foreman's cards use ──
const CARD_COLOR: Record<string, string> = { Accent: "var(--run)", Good: "var(--go)", Warning: "var(--hivis-ink)", Attention: "var(--stop)" };
/** `onSubmit` makes Action.Submit buttons work, as they do in Teams on a card a flow is waiting on. */
function AdaptiveCard({ card, onSubmit, busy }: { card: any; onSubmit?: (action: string, inputs: Record<string, string>) => void; busy?: boolean }) {
    const [inputs, setInputs] = useState<Record<string, string>>({});
    return (
        <div className="acard">
            {(card.body ?? []).map((el: any, i: number) => {
                if (el.type === "TextBlock")
                    return (
                        <div key={i} className={`acard-text${el.weight === "Bolder" ? " bold" : ""} ${el.size === "Medium" ? "medium" : el.size === "Small" ? "small" : ""}`} style={{ color: el.color ? CARD_COLOR[el.color] : undefined }}>
                            {el.text}
                        </div>
                    );
                if (el.type === "FactSet")
                    return (
                        <dl key={i} className="acard-facts">
                            {el.facts.map((f: any) => (
                                <div key={f.title}>
                                    <dt>{f.title}</dt>
                                    <dd>{f.value}</dd>
                                </div>
                            ))}
                        </dl>
                    );
                if (el.type === "Input.Text")
                    return <textarea key={i} className="input acard-input" rows={el.isMultiline ? 3 : 1} placeholder={el.placeholder} value={inputs[el.id] ?? ""} onChange={(e) => setInputs({ ...inputs, [el.id]: e.target.value })} disabled={!onSubmit} aria-label={el.placeholder ?? el.id} />;
                return null;
            })}
            {card.actions?.length ? (
                <div className="acard-actions">
                    {card.actions.map((a: any) =>
                        a.type === "Action.Submit" ? (
                            <button key={a.title} type="button" className={a.style === "positive" ? "primary" : a.style === "destructive" ? "destructive" : ""} disabled={!onSubmit || busy} title={onSubmit ? undefined : "Buttons work only while the flow waits for an answer"} onClick={() => onSubmit?.(a.data?.action, inputs)}>
                                {a.title}
                            </button>
                        ) : (
                            <a key={a.title} href={a.url} target={a.url.includes("/#/") ? undefined : "_blank"} rel="noreferrer">
                                {a.title}
                            </a>
                        ),
                    )}
                </div>
            ) : null}
        </div>
    );
}

function Inbox() {
    const inbox = useRpc<any>("notify.inbox", { limit: 150 }, ["notify"]);
    const { busy, run } = useAction();
    const open = (entry: any) => {
        if (!entry.read) void rpc("notify.mark_read", { ids: [entry.id] });
        go(entry.path);
    };
    return (
        <div className="card">
            <div className="card-head">
                <h3>Inbox</h3>
                <span className="muted" style={{ fontSize: 12.5 }}>
                    {inbox.data ? `${inbox.data.unread} unread` : ""}
                </span>
                <span className="grow" />
                <button data-edit className="btn sm" disabled={busy || !inbox.data?.unread} onClick={() => run(() => rpc("notify.mark_read"), "All marked as read")}>
                    Mark all as read
                </button>
            </div>
            <div className="list">
                {inbox.data?.entries.length ? (
                    inbox.data.entries.map((entry: any) => (
                        <button key={entry.id} className={`list-row inbox-row${entry.read ? " read" : ""}`} onClick={() => open(entry)}>
                            <Lamp status={SEVERITY_LAMP[entry.severity] ?? "idle"} bare />
                            <span className="grow" style={{ minWidth: 0 }}>
                                <span className="inbox-title truncate">{entry.title}</span>
                                <span className="muted truncate" style={{ display: "block", fontSize: 12.5 }}>
                                    {entry.text}
                                </span>
                            </span>
                            <span className="mono muted">{relTime(entry.ts)}</span>
                        </button>
                    ))
                ) : inbox.loading ? null : (
                    <Empty title="Nothing yet">Approvals, failures and finished tickets are listed here as they happen.</Empty>
                )}
            </div>
        </div>
    );
}

function TeamsPreview({ channels }: { channels: any[] }) {
    const mocks = channels.filter((c) => c.kind === "mock_teams");
    const flows = useRpc<any[]>("mockflows.list", {}, ["notify"]);
    const flowChannels = [...new Set((flows.data ?? []).filter((f) => f.kind === "teams").map((f) => f.channel as string))];
    const [channelId, setChannelId] = useState("");
    const [actingAs, setActingAs] = useState("Mock Approver");
    const messages = useRpc<any[]>("mockteams.messages", { channelId: channelId || undefined }, ["notify"]);
    const { busy, run } = useAction();
    const names = new Map<string, string>(channels.map((c) => [c.id, c.name]));
    const respond = (messageId: string, action: string, inputs: Record<string, string>) =>
        run(() => rpc("mockteams.respond", { messageId, action, answer: inputs.answer, userName: actingAs.trim() || "Mock Approver" }), action === "answer" ? "Answer sent from Teams" : action === "approve" ? "Approved in Teams" : "Denied in Teams");
    if (!mocks.length && !flowChannels.length && !messages.data?.length)
        return (
            <div className="card">
                <Empty title="No Teams preview channel">
                    Add a “Teams preview” channel and a rule that sends to it, or a Power Automate channel with a practice flow. Cards then appear here exactly as Teams would receive them.
                    <br />
                    <button data-edit className="btn primary" disabled={busy} onClick={() => run(async () => rpc("notifyrules.create", { name: "Everything", channelId: (await rpc<any>("channels.create", { name: "Teams preview", kind: "mock_teams" })).id }), "Preview channel added")}>
                        Add a preview channel
                    </button>
                </Empty>
            </div>
        );
    const answerable = messages.data?.some((m) => m.ask && !m.ask.answered);
    return (
        <div className="teams">
            <header className="teams-head">
                <span className="teams-logo" aria-hidden>
                    T
                </span>
                <select className="input" style={{ width: 260 }} value={channelId} onChange={(e) => setChannelId(e.target.value)} aria-label="Preview channel">
                    <option value="">All preview channels</option>
                    {mocks.map((c) => (
                        <option key={c.id} value={c.id}>
                            {c.name}
                        </option>
                    ))}
                    {flowChannels.map((name) => (
                        <option key={name} value={name}>
                            {name} (practice flow)
                        </option>
                    ))}
                </select>
                <span className="muted grow" style={{ fontSize: 12.5 }}>
                    A stand-in for Teams. These are the Adaptive Cards a real channel would receive.
                </span>
                {answerable ? (
                    <label className="row" style={{ gap: 6, fontSize: 12.5 }}>
                        <span className="muted">Answering as</span>
                        <input className="input" style={{ width: 150 }} value={actingAs} onChange={(e) => setActingAs(e.target.value)} aria-label="Teams user answering the cards" />
                    </label>
                ) : null}
                <button data-edit className="btn sm" disabled={busy || !messages.data?.length} onClick={() => run(() => rpc("mockteams.clear", { channelId: channelId || undefined }), "Cleared")}>
                    Clear
                </button>
            </header>
            <div className="teams-feed">
                {messages.data?.length ? (
                    messages.data.map((m) => (
                        <div key={m.id} className="teams-msg">
                            <span className="teams-avatar" aria-hidden>
                                F
                            </span>
                            <div className="grow" style={{ minWidth: 0 }}>
                                <div className="teams-meta">
                                    <b>{m.via === "flow" ? "Flow bot" : "Foreman"}</b>{" "}
                                    <span className="muted">
                                        {m.via === "flow" ? "via Power Automate" : "via Workflows"} · {names.get(m.channel) ?? m.channel} · {relTime(m.ts)}
                                        {m.updatedAt ? ` · answered ${relTime(m.updatedAt)}` : m.ask ? " · waiting for an answer" : ""}
                                    </span>
                                </div>
                                <AdaptiveCard key={m.updatedAt ?? m.id} card={m.payload.attachments[0].content} busy={busy} onSubmit={m.ask && !m.ask.answered ? (action, inputs) => void respond(m.id, action, inputs) : undefined} />
                            </div>
                        </div>
                    ))
                ) : (
                    <p className="muted" style={{ padding: 24 }}>
                        No messages yet. They arrive as soon as a matching event happens.
                    </p>
                )}
            </div>
        </div>
    );
}

export function FlowSetup({ flows }: { flows: any }) {
    const { busy, run } = useAction();
    const [form, setForm] = useState<any>(null);
    useEffect(() => {
        if (flows && !form) setForm({ tenantId: flows.tenantId, clientId: flows.clientId, secret: "", approvers: flows.approvers.join("\n") });
    }, [flows, form]);
    if (!flows || !form) return null;
    const secretName = flows.secretName || "power-automate-secret";
    const save = (e: React.FormEvent) => {
        e.preventDefault();
        void run(async () => {
            // The client secret goes to the vault; the settings hold only its name.
            if (form.secret) await rpc("secrets.set", { name: secretName, secretValue: form.secret, description: "Client secret Foreman signs in to Power Automate flows with" });
            await rpc("flows.configure", { tenantId: form.tenantId.trim(), clientId: form.clientId.trim(), secretName: form.secret || flows.secretName ? secretName : "", approvers: form.approvers.split(/[\s,]+/).filter(Boolean) });
            setForm({ ...form, secret: "" });
        }, "Power Automate settings saved");
    };
    return (
        <div className="card">
            <div className="card-head">
                <h3>Power Automate</h3>
            </div>
            <div className="card-body stack">
                <span className="hint">
                    Foreman reaches Teams by calling Power Automate flows; nothing in Microsoft 365 calls Foreman. On a Power Automate channel, approvals and questions arrive with Approve, Deny or an answer box. The flow waits for a person and hands the answer back when Foreman next checks, and the decision is recorded under that person's name.
                </span>
                <form data-settings className="stack" onSubmit={save}>
                    <Field label="Who may decide from Teams" hint="Entra object ids, one per line. Empty lets anyone who can see the card decide.">
                        <textarea className="input code" rows={2} value={form.approvers} onChange={(e) => setForm({ ...form, approvers: e.target.value })} />
                    </Field>
                    <span className="label">Entra sign-in (only for flows that let in named users only)</span>
                    <div className="cols" style={{ gridTemplateColumns: "1fr 1fr" }}>
                        <Field label="Tenant ID">
                            <input className="input code" value={form.tenantId} onChange={(e) => setForm({ ...form, tenantId: e.target.value })} placeholder="00000000-0000-0000-0000-000000000000" />
                        </Field>
                        <Field label="App (client) ID">
                            <input className="input code" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} />
                        </Field>
                    </div>
                    <Field label="Client secret" hint={flows.secretName ? `Stored as “${flows.secretName}”. Type a new one only to replace it.` : "Stored encrypted under Secrets. It is never shown again."}>
                        <input className="input code" type="password" value={form.secret} onChange={(e) => setForm({ ...form, secret: e.target.value })} placeholder={flows.secretName ? "••••••••  (stored)" : ""} autoComplete="new-password" />
                    </Field>
                    <div>
                        <button className="btn primary" disabled={busy}>
                            Save
                        </button>
                    </div>
                </form>
                <div className="field">
                    <span className="label">Recently sent to Teams</span>
                    {flows.asks.length ? (
                        <div className="list">
                            {flows.asks.slice(0, 8).map((a: any) => (
                                <div key={a.id} className="list-row">
                                    <Lamp status={ASK_LAMP[a.state] ?? "idle"} bare />
                                    <div className="grow" style={{ minWidth: 0 }}>
                                        <div className="truncate">{a.summary ?? a.approvalId}</div>
                                        <div className="muted truncate" style={{ fontSize: 12 }}>
                                            {ASK_LABEL[a.state] ?? a.state} · {a.channelName}
                                            {a.detail ? ` · ${a.detail}` : ""}
                                        </div>
                                    </div>
                                    <span className="mono muted">{relTime(a.updatedAt)}</span>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <span className="hint">Nothing yet. Approvals and questions sent to a Power Automate channel are listed here with what became of them.</span>
                    )}
                </div>
            </div>
        </div>
    );
}

function ChannelAddress({ channel: c }: { channel: any }) {
    const { busy, run } = useAction();
    const [url, setUrl] = useState("");
    return (
        <form
            data-edit
            className="row"
            style={{ gap: 6, marginTop: 6 }}
            onSubmit={(e) => {
                e.preventDefault();
                void run(() => rpc("channels.update", { channelId: c.id, webhookUrl: url.trim(), enabled: true }), "Address saved").then((out) => out && setUrl(""));
            }}
        >
            <input className="input code grow" type="password" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Flow address (https://…)" aria-label={`Address for ${c.name}`} autoComplete="off" required />
            <button className="btn sm primary" disabled={busy || !url.trim()}>
                Save
            </button>
        </form>
    );
}

function Setup({ channels, agents, settings, flows }: { channels: any[]; agents: any[]; settings: any; flows: any }) {
    const rules = useRpc<any[]>("notifyrules.list", {}, ["notify", "agents"]);
    const { busy, run } = useAction();
    const [channel, setChannel] = useState({ name: "", kind: "teams_flow", webhookUrl: "", entra: false, practice: false });
    const [rule, setRule] = useState<{ name: string; events: string[]; agentId: string; project: string; channelId: string }>({ name: "", events: [], agentId: "", project: "", channelId: "" });
    const [form, setForm] = useState<any>(null);
    useEffect(() => {
        if (settings && !form) setForm({ agingMinutes: settings.agingMinutes, digestEnabled: settings.digestEnabled, digestCron: settings.digestCron, digestTimezone: settings.digestTimezone, ratePerMinute: settings.ratePerMinute });
    }, [settings, form]);
    const kinds: { kind: string; label: string }[] = settings?.eventKinds ?? [];
    const label = (kind: string) => kinds.find((k) => k.kind === kind)?.label ?? kind;
    const toggleEvent = (kind: string) => setRule({ ...rule, events: rule.events.includes(kind) ? rule.events.filter((k) => k !== kind) : [...rule.events, kind] });

    const addChannel = async (e: React.FormEvent) => {
        e.preventDefault();
        const out = await run(() => rpc("channels.create", { name: channel.name, kind: channel.kind, webhookUrl: channel.kind === "mock_teams" ? undefined : channel.webhookUrl, entra: channel.kind === "teams_flow" && channel.entra }), "Channel added");
        if (out) setChannel({ name: "", kind: channel.kind, webhookUrl: "", entra: false, practice: false });
    };
    const practiceFlow = async () => {
        const out = await run(() => rpc<any>("mockflows.create", { name: channel.name.trim() || "Practice flow", kind: "teams", channel: `${channel.name.trim() || "Practice"} (flow)` }));
        if (out) setChannel({ ...channel, webhookUrl: out.webhookUrl, practice: true });
    };
    const addRule = async (e: React.FormEvent) => {
        e.preventDefault();
        const out = await run(() => rpc("notifyrules.create", { name: rule.name, events: rule.events, agentId: rule.agentId || null, project: rule.project.trim() || null, channelId: rule.channelId }), "Rule added");
        if (out) setRule({ ...rule, name: "", events: [] });
    };

    return (
        <div className="split" style={{ gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" }}>
            <div className="stack">
                <div className="card">
                    <div className="card-head">
                        <h3>Channels</h3>
                        <span className="muted" style={{ fontSize: 12.5 }}>
                            Where messages can go.
                        </span>
                    </div>
                    <div className="list">
                        {channels.length ? (
                            channels.map((c) => (
                                <div key={c.id} className="list-row">
                                    <Lamp status={c.enabled ? "ok" : "idle"} bare />
                                    <div className="grow" style={{ minWidth: 0 }}>
                                        <div style={{ fontWeight: 600 }}>{c.name}</div>
                                        <div className="muted mono truncate" style={{ fontSize: 12 }}>
                                            {KIND_LABEL[c.kind] ?? c.kind} · {c.address}
                                            {c.entra ? " · Entra sign-in" : ""}
                                        </div>
                                        {c.kind !== "mock_teams" && /^No address/.test(c.address) ? <ChannelAddress channel={c} /> : null}
                                    </div>
                                    <button data-edit className="btn sm" disabled={busy} onClick={() => run(async () => { const d = await rpc<any>("channels.test", { channelId: c.id }); if (d.status !== "sent") throw new Error(`Test not delivered: ${d.error}`); }, "Test message delivered")}>
                                        Send test
                                    </button>
                                    <button data-edit className="btn sm" disabled={busy} onClick={() => run(() => rpc("channels.update", { channelId: c.id, enabled: !c.enabled }))}>
                                        {c.enabled ? "Turn off" : "Turn on"}
                                    </button>
                                    <button data-edit className="btn sm ghost danger" disabled={busy} onClick={() => confirm(`Delete channel “${c.name}” and its rules?`) && run(() => rpc("channels.delete", { channelId: c.id }), "Channel deleted")}>
                                        Delete
                                    </button>
                                </div>
                            ))
                        ) : (
                            <Empty title="No channels yet">Notifications still reach the inbox. Add a channel to send them to Teams.</Empty>
                        )}
                    </div>
                    <form data-edit className="form-section" style={{ borderTop: "1px solid var(--line)" }} onSubmit={addChannel}>
                        <h3>Add a channel</h3>
                        <Segmented label="Channel kind" value={channel.kind} onChange={(kind) => setChannel({ ...channel, kind, webhookUrl: "", practice: false })} options={[{ value: "teams_flow", label: "Teams (Power Automate)" }, { value: "teams", label: "Teams webhook" }, { value: "mock_teams", label: "Teams preview" }, { value: "webhook", label: "Webhook" }]} />
                        <Field label="Name">
                            <input className="input" value={channel.name} onChange={(e) => setChannel({ ...channel, name: e.target.value })} placeholder={channel.kind === "webhook" ? "Ops webhook" : "Payments team"} required />
                        </Field>
                        {channel.kind === "teams_flow" ? (
                            <>
                                <Field label="Flow address" hint={channel.practice ? "A practice flow: its cards appear under Teams preview, where its buttons work." : "The HTTP URL of the flow's “When an HTTP request is received” trigger, from Foreman's “notify and ask” template. Approvals and questions get Approve, Deny or an answer box. Treat it as a secret; Foreman shows only its last characters afterwards."}>
                                    <div className="row wrap" style={{ gap: 6 }}>
                                        <input className="input code grow" style={{ minWidth: 200 }} type="password" autoComplete="off" value={channel.webhookUrl} onChange={(e) => setChannel({ ...channel, webhookUrl: e.target.value, practice: false })} placeholder="https://…" required />
                                        <button type="button" className="btn sm" disabled={busy} onClick={() => void practiceFlow()}>
                                            Use a practice flow
                                        </button>
                                    </div>
                                </Field>
                                <label className="row" style={{ gap: 8 }}>
                                    <input type="checkbox" checked={channel.entra} onChange={(e) => setChannel({ ...channel, entra: e.target.checked })} />
                                    <span>The trigger lets in only Foreman's Entra app (set under Power Automate below)</span>
                                </label>
                            </>
                        ) : channel.kind !== "mock_teams" ? (
                            <Field
                                label="Webhook address"
                                hint={channel.kind === "teams" ? "In Teams: channel menu → Workflows → “Send webhook alerts to a channel”, then paste the address it gives you. Treat it as a secret; Foreman shows only its last characters afterwards." : "Foreman POSTs plain JSON: event, severity, title, text, facts, links."}
                            >
                                <input className="input code" type="url" value={channel.webhookUrl} onChange={(e) => setChannel({ ...channel, webhookUrl: e.target.value })} placeholder="https://…" required />
                            </Field>
                        ) : (
                            <span className="hint">A stand-in for Teams inside Foreman. No address needed; cards show up under Teams preview.</span>
                        )}
                        <div>
                            <button className="btn primary" disabled={busy || !channel.name.trim()}>
                                Add channel
                            </button>
                        </div>
                    </form>
                </div>

                <div className="card">
                    <div className="card-head">
                        <h3>Power Automate</h3>
                        <span className="grow" />
                        <a className="btn sm" href="#/tools/teams">
                            Teams settings
                        </a>
                    </div>
                    <div className="card-body">
                        <span className="hint">
                            {flows?.approvers?.length ? `${flows.approvers.length} named ${flows.approvers.length === 1 ? "person" : "people"} may decide from Teams. ` : "Anyone who sees a card may decide from Teams. "}
                            Who may decide, the Entra sign-in for flows and what was recently sent to Teams are under Tools → Teams.
                        </span>
                    </div>
                </div>

                <div className="card">
                    <div className="card-head">
                        <h3>Timing</h3>
                    </div>
                    {form ? (
                        <form
                            data-settings
                            className="card-body stack"
                            onSubmit={(e) => {
                                e.preventDefault();
                                void run(() => rpc("notify.configure", { ...form, agingMinutes: Number(form.agingMinutes), ratePerMinute: Number(form.ratePerMinute) }), "Saved");
                            }}
                        >
                            <div className="cols" style={{ gridTemplateColumns: "1fr 1fr" }}>
                                <Field label="Flag a waiting ticket after (min)" hint="0 turns this off.">
                                    <input className="input code" type="number" min={0} value={form.agingMinutes} onChange={(e) => setForm({ ...form, agingMinutes: e.target.value })} />
                                </Field>
                                <Field label="Most messages per channel per minute" hint="Extra ones are logged as skipped.">
                                    <input className="input code" type="number" min={1} value={form.ratePerMinute} onChange={(e) => setForm({ ...form, ratePerMinute: e.target.value })} />
                                </Field>
                            </div>
                            <label className="row" style={{ gap: 8 }}>
                                <input type="checkbox" checked={form.digestEnabled} onChange={(e) => setForm({ ...form, digestEnabled: e.target.checked })} />
                                <span>Send a daily digest</span>
                            </label>
                            {form.digestEnabled ? (
                                <div className="cols" style={{ gridTemplateColumns: "1fr 1fr" }}>
                                    <Field label="When (cron)" hint="minute hour day month weekday">
                                        <input className="input code" value={form.digestCron} onChange={(e) => setForm({ ...form, digestCron: e.target.value })} />
                                    </Field>
                                    <Field label="Time zone">
                                        <input className="input code" value={form.digestTimezone} onChange={(e) => setForm({ ...form, digestTimezone: e.target.value })} />
                                    </Field>
                                </div>
                            ) : null}
                            <div className="row">
                                <button className="btn primary" disabled={busy}>
                                    Save
                                </button>
                                <button data-edit type="button" className="btn" disabled={busy} onClick={() => run(() => rpc("notify.send_digest"), "Digest sent")}>
                                    Send digest now
                                </button>
                                {settings?.nextDigestAt ? <span className="hint">Next digest {relTime(settings.nextDigestAt)}.</span> : null}
                            </div>
                        </form>
                    ) : null}
                </div>
            </div>

            <div className="card">
                <div className="card-head">
                    <h3>Rules</h3>
                    <span className="muted" style={{ fontSize: 12.5 }}>
                        Which events go to which channel.
                    </span>
                </div>
                <div className="list">
                    {rules.data?.length ? (
                        rules.data.map((r) => (
                            <div key={r.id} className="list-row" style={{ alignItems: "flex-start" }}>
                                <div className="grow" style={{ minWidth: 0 }}>
                                    <div style={{ fontWeight: 600 }}>
                                        {r.name} <span className="muted" style={{ fontWeight: 400 }}>→ {r.channelName}</span>
                                    </div>
                                    <div className="row wrap" style={{ gap: 5, marginTop: 5 }}>
                                        {r.events.length ? (
                                            r.events.map((k: string) => (
                                                <span key={k} className="tag">
                                                    {label(k)}
                                                </span>
                                            ))
                                        ) : (
                                            <span className="tag">every event</span>
                                        )}
                                        {r.agentName ? <span className="tag hivis">agent: {r.agentName}</span> : null}
                                        {r.project ? <span className="tag hivis">project: {r.project}</span> : null}
                                        {!r.enabled ? <span className="tag">off</span> : null}
                                    </div>
                                </div>
                                <button data-edit className="btn sm" disabled={busy} onClick={() => run(() => rpc("notifyrules.update", { ruleId: r.id, enabled: !r.enabled }))}>
                                    {r.enabled ? "Turn off" : "Turn on"}
                                </button>
                                <button data-edit className="btn sm ghost danger" disabled={busy} onClick={() => confirm(`Delete rule “${r.name}”?`) && run(() => rpc("notifyrules.delete", { ruleId: r.id }), "Rule deleted")}>
                                    Delete
                                </button>
                            </div>
                        ))
                    ) : (
                        <Empty title="No rules yet">A channel receives nothing until a rule points at it.</Empty>
                    )}
                </div>
                <form data-edit className="form-section" style={{ borderTop: "1px solid var(--line)" }} onSubmit={addRule}>
                    <h3>Add a rule</h3>
                    <div className="cols" style={{ gridTemplateColumns: "1fr 1fr" }}>
                        <Field label="Rule name">
                            <input className="input" value={rule.name} onChange={(e) => setRule({ ...rule, name: e.target.value })} placeholder="Payments approvals" required />
                        </Field>
                        <Field label="Send to">
                            <select className="input" value={rule.channelId} onChange={(e) => setRule({ ...rule, channelId: e.target.value })} required>
                                <option value="">Choose a channel…</option>
                                {channels.map((c) => (
                                    <option key={c.id} value={c.id}>
                                        {c.name}
                                    </option>
                                ))}
                            </select>
                        </Field>
                    </div>
                    <div className="field">
                        <span className="label">Events</span>
                        <div className="row wrap" style={{ gap: 6 }}>
                            {kinds.map((k) => (
                                <button key={k.kind} type="button" className="chip" style={{ fontFamily: "var(--body)" }} aria-pressed={rule.events.includes(k.kind)} onClick={() => toggleEvent(k.kind)}>
                                    {k.label}
                                </button>
                            ))}
                        </div>
                        <span className="hint">{rule.events.length ? `${rule.events.length} selected.` : "None selected means every event."}</span>
                    </div>
                    <div className="cols" style={{ gridTemplateColumns: "1fr 1fr" }}>
                        <Field label="Only for agent">
                            <select className="input" value={rule.agentId} onChange={(e) => setRule({ ...rule, agentId: e.target.value })}>
                                <option value="">Any agent</option>
                                {agents.map((a) => (
                                    <option key={a.id} value={a.id}>
                                        {a.name}
                                    </option>
                                ))}
                            </select>
                        </Field>
                        <Field label="Only for Jira project">
                            <input className="input code" value={rule.project} onChange={(e) => setRule({ ...rule, project: e.target.value })} placeholder="any" />
                        </Field>
                    </div>
                    <div>
                        <button className="btn primary" disabled={busy || !rule.name.trim() || !rule.channelId}>
                            Add rule
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}

function Log() {
    const log = useRpc<any[]>("notify.log", { limit: 200 }, ["notify"]);
    const lamp: Record<string, string> = { sent: "ok", failed: "error", retrying: "pending", skipped: "idle" };
    return (
        <div className="card">
            {log.data?.length ? (
                <div className="scroll-x">
                    <table className="grid">
                        <thead>
                            <tr>
                                <th>Result</th>
                                <th>Message</th>
                                <th>Channel</th>
                                <th className="num">Tries</th>
                                <th className="num">When</th>
                            </tr>
                        </thead>
                        <tbody>
                            {log.data.map((d) => (
                                <tr key={d.id}>
                                    <td>
                                        <span className={`lamp ${lamp[d.status]}`}>{d.status[0].toUpperCase() + d.status.slice(1)}</span>
                                    </td>
                                    <td style={{ maxWidth: 520 }}>
                                        <div className="truncate">{d.title}</div>
                                        {d.error ? (
                                            <div className="truncate" style={{ fontSize: 12.5, color: d.status === "skipped" ? "var(--ink-3)" : "var(--stop)" }}>
                                                {d.error}
                                            </div>
                                        ) : null}
                                    </td>
                                    <td>{d.channelName}</td>
                                    <td className="num">{d.attempts}</td>
                                    <td className="num">{relTime(d.ts)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : log.loading ? null : (
                <Empty title="Nothing sent yet">Each attempt to deliver a message to a channel is recorded here, with the reason when it fails.</Empty>
            )}
        </div>
    );
}

export function Notifications({ view: initial }: { view?: string }) {
    useTick();
    const view = (["inbox", "teams", "setup", "log"].includes(initial ?? "") ? initial : "inbox") as View;
    const channels = useRpc<any[]>("channels.list", {}, ["notify"]);
    const agents = useRpc<any[]>("agents.list", {}, ["agents"]);
    const settings = useRpc<any>("notify.settings", {}, ["notify"]);
    const flows = useRpc<any>("flows.status", {}, ["notify"]);
    return (
        <div className="page">
            <header className="page-head">
                <div className="grow">
                    <h1>Notifications</h1>
                    <p>What Foreman tells people, and where. Everything lands in the inbox; rules decide what also goes to Teams.</p>
                </div>
                <Segmented label="View" value={view} onChange={(v) => go(`/notifications/${v}`)} options={[{ value: "inbox", label: "Inbox" }, { value: "teams", label: "Teams preview" }, { value: "setup", label: "Channels & rules" }, { value: "log", label: "Delivery log" }]} />
            </header>
            <ErrorBanner error={channels.error} />
            {view === "inbox" ? <Inbox /> : view === "teams" ? <TeamsPreview channels={channels.data ?? []} /> : view === "setup" ? <Setup channels={channels.data ?? []} agents={agents.data ?? []} settings={settings.data} flows={flows.data} /> : <Log />}
        </div>
    );
}
