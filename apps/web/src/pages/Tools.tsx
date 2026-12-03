import { useState } from "react";
import { go, useRpc } from "../api.ts";
import { ConnectionList } from "./Connections.tsx";
import { JiraSettings } from "./JiraSettings.tsx";
import { FlowSetup } from "./Notifications.tsx";
import { PowerPlatform } from "./PowerPlatform.tsx";
import { Empty, ErrorBanner } from "../ui.tsx";

const TOPICS = ["connections", "agents", "work", "powerplatform", "notify"];
const STATE_LAMP: Record<string, string> = { ready: "ok", practice: "review", attention: "error", not_set_up: "queued" };
const EFFECT_LABEL: Record<string, string> = { read: "reads", change: "changes", destructive: "destructive" };
const RULE_LABEL: Record<string, string> = { allow: "runs without asking", ask: "asks a person first", deny: "never allowed" };

function StateLamp({ integration: i }: { integration: any }) {
    return (
        <span className={`lamp ${STATE_LAMP[i.state] ?? "idle"}`} role="status">
            {i.stateText}
        </span>
    );
}

function Effect({ effect }: { effect: string | null }) {
    if (!effect) return <span className="muted">—</span>;
    return <span className={`tag${effect === "destructive" ? " stop" : ""}`}>{EFFECT_LABEL[effect] ?? effect}</span>;
}

function AgentLinks({ agents, none }: { agents: any[]; none: string }) {
    if (!agents.length) return <span className="muted">{none}</span>;
    return (
        <span>
            {agents.map((a, n) => (
                <span key={a.id}>
                    {n ? ", " : ""}
                    <a href={`#/agents/${a.id}`}>{a.name}</a>
                </span>
            ))}
        </span>
    );
}

/** "12 tools: 9 read, 3 change" — the shape of what an integration gives agents, at a glance. */
function toolCount(tools: any[]) {
    if (!tools.length) return "No tools yet";
    const by = (e: string) => tools.filter((t) => t.effect === e).length;
    const parts = [["read", by("read")], ["change", by("change")], ["destructive", by("destructive")]].filter(([, n]) => n).map(([e, n]) => `${n} ${e === "read" ? "read" : e === "change" ? "change" : "destructive"}`);
    return `${tools.length} tool${tools.length === 1 ? "" : "s"}${parts.length ? `: ${parts.join(", ")}` : ""}`;
}

export function Tools({ id }: { id?: string }) {
    const catalog = useRpc<any[]>("tools.catalog", {}, TOPICS);
    const list = catalog.data ?? [];
    const current = id ? list.find((i) => i.id === id) : undefined;
    if (id && catalog.data && !current) {
        return (
            <div className="page">
                <div className="empty">
                    <strong>No such tool</strong>
                    <a className="btn" href="#/tools">
                        Back to Tools
                    </a>
                </div>
            </div>
        );
    }
    if (current) return <ToolPage integration={current} />;
    return (
        <div className="page">
            <header className="page-head">
                <div className="grow">
                    <h1>Tools</h1>
                    <p>Everything Foreman and its agents reach: how each one is set up, and the tools it gives agents. Agents get only the tools switched on in their studio, and every call goes through the guardrails.</p>
                </div>
            </header>
            <ErrorBanner error={catalog.error} />
            <div className="tool-grid">
                {list.map((i) => (
                    // The whole card opens the tool; the title is the real link, for the keyboard.
                    <div key={i.id} className="card tool-card" onClick={(e) => !(e.target as HTMLElement).closest("a") && go(`/tools/${i.id}`)}>
                        <div className="card-head">
                            <h3>
                                <a href={`#/tools/${i.id}`}>{i.name}</a>
                            </h3>
                            <span className="grow" />
                            <StateLamp integration={i} />
                        </div>
                        <div className="card-body stack" style={{ gap: 12 }}>
                            <p className="muted" style={{ margin: 0 }}>
                                {i.about}
                            </p>
                            {i.settings.length ? (
                                <dl className="kv">
                                    {i.settings.slice(0, 4).map(([k, v]: [string, string]) => (
                                        <div key={k} style={{ display: "contents" }}>
                                            <dt>{k}</dt>
                                            <dd className="truncate" title={v}>
                                                {v}
                                            </dd>
                                        </div>
                                    ))}
                                </dl>
                            ) : null}
                            <div className="stack" style={{ gap: 6 }}>
                                <span className="label">{toolCount(i.tools)}</span>
                                {i.tools.length ? (
                                    <div className="row wrap" style={{ gap: 4 }}>
                                        {i.tools.slice(0, 8).map((t: any) => (
                                            <span key={`${t.source}:${t.name}`} className={`tag${t.effect === "destructive" ? " stop" : ""}`}>
                                                {t.name}
                                            </span>
                                        ))}
                                        {i.tools.length > 8 ? <span className="tag">+{i.tools.length - 8} more</span> : null}
                                    </div>
                                ) : (
                                    <span className="hint">{i.toolsNote ?? (i.state === "not_set_up" ? "Connect it to give agents its tools." : "")}</span>
                                )}
                            </div>
                            <span className="hint">
                                Used by <AgentLinks agents={i.agents} none="no agent yet" />
                            </span>
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}

function ToolPage({ integration: i }: { integration: any }) {
    return (
        <div className="page">
            <header className="page-head">
                <div className="grow">
                    <a className="hint" href="#/tools">
                        ← Tools
                    </a>
                    <h1>{i.name}</h1>
                    <p>{i.about}</p>
                </div>
                <StateLamp integration={i} />
            </header>
            <div className="stack" style={{ gap: 20 }}>
                <ToolTable integration={i} />
                <Configuration integration={i} />
            </div>
        </div>
    );
}

function ToolTable({ integration: i }: { integration: any }) {
    const [open, setOpen] = useState<string | null>(null);
    const sources = new Set(i.tools.map((t: any) => t.source));
    return (
        <section className="card">
            <div className="card-head">
                <h3>Tools agents get</h3>
                <span className="hint">{toolCount(i.tools)}</span>
                <span className="grow" />
                <span className="hint">
                    Used by <AgentLinks agents={i.agents} none="no agent yet" />
                </span>
            </div>
            {i.tools.length ? (
                <div className="scroll-x">
                    <table className="grid">
                        <thead>
                            <tr>
                                <th>Tool</th>
                                <th>What it does</th>
                                <th>Calling it</th>
                                {sources.size > 1 || !sources.has("Foreman") ? <th>From</th> : null}
                            </tr>
                        </thead>
                        <tbody>
                            {i.tools.map((t: any) => {
                                const key = `${t.source}:${t.name}`;
                                return (
                                    <tr key={key}>
                                        <td style={{ whiteSpace: "nowrap" }}>
                                            <span className="mono" style={{ fontWeight: 600 }}>
                                                {t.name}
                                            </span>
                                            {t.title !== t.name ? <div className="hint">{t.title}</div> : null}
                                        </td>
                                        <td>
                                            {t.description ? (
                                                <button type="button" className={`tool-desc${open === key ? " open" : ""}`} onClick={() => setOpen(open === key ? null : key)} aria-expanded={open === key}>
                                                    {t.description}
                                                </button>
                                            ) : (
                                                <span className="muted">The server gave no description</span>
                                            )}
                                        </td>
                                        <td style={{ whiteSpace: "nowrap" }}>
                                            {t.effect || !t.rule ? <Effect effect={t.effect} /> : null}
                                            {t.rule ? <div className="hint" title="By the connection's own rules. An agent's guardrail rules come first.">{RULE_LABEL[t.rule]}</div> : null}
                                        </td>
                                        {sources.size > 1 || !sources.has("Foreman") ? <td>{t.source}</td> : null}
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            ) : (
                <Empty title="No tools yet">{i.toolsNote ?? (i.presets.length ? "Add a connection below; its tools appear here." : "Nothing is connected yet.")}</Empty>
            )}
            {i.tools.length && i.toolsNote ? (
                <div className="card-body" style={{ borderTop: "1px solid var(--line)" }}>
                    <span className="hint">{i.toolsNote}</span>
                </div>
            ) : null}
            <div className="card-body" style={{ borderTop: "1px solid var(--line)" }}>
                <span className="hint">
                    {i.id === "powerplatform"
                        ? "Switch tools on per agent under Power Platform tools in its studio. Changes need the agent signed in as the operator; destructive tools are denied until a guardrail rule names them."
                        : i.id === "jira"
                          ? "Give an agent the Jira connection below, or switch the tools on one by one under Foreman tools in its studio. Changes wait for approval unless a rule allows them."
                          : "Switch a connection on for an agent under Tools in its studio. The connection's rules decide what runs without asking."}
                </span>
            </div>
        </section>
    );
}

function Configuration({ integration: i }: { integration: any }) {
    const ids = i.connections.map((c: any) => c.id);
    switch (i.id) {
        case "powerplatform":
            return <PowerPlatform embedded />;
        case "jira":
            return (
                <>
                    <JiraSettings />
                    <Section title="Jira for agents" hint="A connection gives agents the Jira tools with their rules in one switch.">
                        <ConnectionList ids={ids} presets={i.presets} addLabel="Add a Jira connection" empty="Without one, switch the Jira tools on per agent in its studio." />
                    </Section>
                </>
            );
        case "teams":
            return <TeamsSettings integration={i} />;
        case "confluence":
            return (
                <Section title="Connections" hint="Each one is a Confluence site with its own sign-in, spaces and rules.">
                    <ConnectionList ids={ids} presets={i.presets} addLabel="Connect Confluence" empty="Data Center signs in with a personal access token, Cloud with an email and an API token." />
                </Section>
            );
        case "github":
            return (
                <Section title="Connections" hint="GitHub's MCP server gives the richest tools but loads only on the Copilot runtime, not in the simulator. The gh command line works on every runtime.">
                    <ConnectionList ids={ids} presets={i.presets} addLabel="Connect GitHub" empty="Use a fine-grained token limited to the repositories the agents need." />
                </Section>
            );
        case "mcp":
            return (
                <Section title="Connections" hint="A hosted server needs only its address; one Foreman starts needs its program on the server. Its tools are listed once it has started: Foreman starts it when you add it, and again when you press Test.">
                    <ConnectionList ids={ids} presets={i.presets} addLabel="Add an MCP server" empty="Microsoft Learn and Microsoft's release communications are public and need no sign-in." />
                </Section>
            );
        default:
            return (
                <Section title="Connections" hint="Command lines and Power Automate flows, each set up once with its rules.">
                    <ConnectionList ids={ids} presets={i.presets} empty="Add the Azure CLI, a Power Automate flow or another command-line tool." />
                </Section>
            );
    }
}

function Section({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) {
    return (
        <section className="stack" style={{ gap: 10 }}>
            <div>
                <h2 className="section-title" style={{ margin: "8px 0 6px" }}>
                    {title}
                </h2>
                <span className="hint">{hint}</span>
            </div>
            {children}
        </section>
    );
}

function TeamsSettings({ integration: i }: { integration: any }) {
    const flows = useRpc<any>("flows.status", {}, ["notify"]);
    const channels = useRpc<any[]>("channels.list", {}, ["notify"]);
    const teams = (channels.data ?? []).filter((c) => c.kind === "teams_flow" || c.kind === "teams");
    return (
        <>
            <div className="split halves">
                <FlowSetup flows={flows.data} />
                <div className="card">
                    <div className="card-head">
                        <h3>Teams channels</h3>
                        <span className="grow" />
                        <a className="btn sm" href="#/notifications/setup">
                            Channels &amp; rules
                        </a>
                    </div>
                    {teams.length ? (
                        <div className="list">
                            {teams.map((c) => (
                                <div key={c.id} className="list-row">
                                    <span className={`lamp bare ${c.enabled ? (c.hasAddress ? "ok" : "error") : "idle"}`} role="img" aria-label={c.enabled ? "On" : "Off"} />
                                    <div className="grow" style={{ minWidth: 0 }}>
                                        <div style={{ fontWeight: 600 }}>{c.name}</div>
                                        <div className="hint">{c.kind === "teams_flow" ? "Power Automate flow: approvals and questions can be answered in Teams" : "Workflows webhook: cards with links only"}
                                            {c.hasAddress ? "" : " · needs the flow's address again"}
                                            {c.enabled ? "" : " · off"}</div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <Empty title="No Teams channel yet">Add a “Teams (Power Automate)” channel under Notifications → Channels &amp; rules, then a rule that sends approvals to it.</Empty>
                    )}
                    <div className="card-body" style={{ borderTop: "1px solid var(--line)" }}>
                        <span className="hint">Channels are where Foreman's own notifications and approval cards go. Rules decide which events reach which channel.</span>
                    </div>
                </div>
            </div>
            <Section title="Teams for agents" hint="Let agents post to Teams or ask a person, each through its own Power Automate flow. Foreman builds the card, so an agent cannot add buttons or make something that looks like an approval.">
                <ConnectionList ids={i.connections.map((c: any) => c.id)} presets={i.presets} addLabel="Add a Teams flow" empty="Agents cannot post to Teams yet." />
            </Section>
        </>
    );
}
