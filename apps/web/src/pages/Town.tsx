import { useEffect, useRef, useState } from "react";
import { THEMES, TownView, isChristmasSeason, isThemeId, type ServiceUse, type ThemeId, type WorldLook } from "@foreman/town";
import { startTownFeed } from "../town/feed.ts";
import { Empty, Segmented } from "../ui.tsx";

const THEME_KEY = "foreman.town.theme";
const CHRISTMAS_KEY = "foreman.town.christmas";
const LEDGER_KEY = "foreman.town.ledger";

function stored(key: string): string | null {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}
function store(key: string, value: string) {
    try {
        localStorage.setItem(key, value);
    } catch {
        /* private mode: the choice lasts for this page only */
    }
}

/** The viewer's last choice, else the classic town, with Christmas on during the season. */
function initialLook(): WorldLook {
    const theme = stored(THEME_KEY);
    const christmas = stored(CHRISTMAS_KEY);
    return {
        theme: THEMES[isThemeId(theme) ? theme : "classic"],
        christmas: christmas === "on" ? true : christmas === "off" ? false : isChristmasSeason(new Date()),
    };
}

const THEME_OPTIONS: { value: ThemeId; label: string }[] = [
    { value: "classic", label: "Classic" },
    { value: "lair", label: "Lair" },
];

/** The town: Foreman's agents at work, with a worker walking to a building for every tool call. */
export function Town() {
    const host = useRef<HTMLDivElement>(null);
    const view = useRef<TownView | null>(null);
    const ledger = useRef<HTMLElement>(null);
    const [look, setLook] = useState<WorldLook>(initialLook);
    const [labels, setLabels] = useState(true);
    const [ledgerOpen, setLedgerOpen] = useState(() => stored(LEDGER_KEY) !== "closed");
    const [services, setServices] = useState<ServiceUse[]>([]);
    const [unavailable, setUnavailable] = useState(false);

    useEffect(() => {
        if (!host.current) return;
        let town: TownView;
        try {
            town = new TownView(host.current, { look, orchestratorName: "Foreman" });
        } catch {
            setUnavailable(true);
            return;
        }
        view.current = town;
        const stop = startTownFeed(town);
        const timer = setInterval(() => setServices(town.servicesUsed()), 500);
        return () => {
            clearInterval(timer);
            stop();
            town.dispose();
            view.current = null;
        };
        // The look is applied through setLook below; the town is built once per visit.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // While the Tools used list floats over the town, the town is framed beside it rather than under it.
    useEffect(() => {
        const el = ledger.current;
        if (!el) return;
        const update = () => {
            const floating = ledgerOpen && getComputedStyle(el).position === "absolute";
            const stageWidth = el.parentElement?.clientWidth ?? 0;
            // The corner it covers, measured from the stage's top-right, plus a little room.
            if (floating) view.current?.setOverlay(stageWidth - el.offsetLeft + 8, el.offsetTop + el.offsetHeight + 8);
            else view.current?.setOverlay(0, 0);
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(el);
        return () => observer.disconnect();
    }, [ledgerOpen]);

    const change = (next: WorldLook) => {
        setLook(next);
        store(THEME_KEY, next.theme.id);
        store(CHRISTMAS_KEY, next.christmas ? "on" : "off");
        view.current?.setLook(next);
    };
    const toggleLabels = () => {
        setLabels(!labels);
        if (view.current) view.current.labelsVisible = !labels;
    };
    const toggleLedger = () => {
        setLedgerOpen(!ledgerOpen);
        store(LEDGER_KEY, ledgerOpen ? "closed" : "open");
    };

    // The agents' own bookkeeping (progress, questions, delegation) goes after the services they use.
    const internal = (id: string) => id === "progress" || id === "questions" || id === "plan" || id === "delegate";
    const rows = [...services.filter((s) => !internal(s.id)), ...services.filter((s) => internal(s.id))];

    return (
        <div className="page town-page">
            <header className="town-bar">
                <h1>Town</h1>
                <p className="grow truncate">Your agents at work. Every tool call is a worker walking to that service's building and back, with a tag saying what it is doing.</p>
                <div className="row">
                    <Segmented label="World" value={look.theme.id} options={THEME_OPTIONS} onChange={(id) => change({ ...look, theme: THEMES[id] })} />
                    <button type="button" className="chip" aria-pressed={look.christmas} onClick={() => change({ ...look, christmas: !look.christmas })}>
                        Christmas
                    </button>
                    <button type="button" className="chip" aria-pressed={labels} onClick={toggleLabels}>
                        Labels
                    </button>
                    <button type="button" className="chip" onClick={() => view.current?.fit()} title="Show the whole town again (F)">
                        Fit town
                    </button>
                </div>
            </header>
            <div className="town-layout">
                <div className="card town-stage" ref={host}>
                    {unavailable && (
                        <Empty title="The town cannot be drawn in this browser">
                            It needs 3D graphics (WebGL), which this browser has switched off or does not have. Every run is still on the <a href="#/runs">Runs</a> page.
                        </Empty>
                    )}
                </div>
                <p className="hint town-hint">Drag to move around, scroll or pinch to zoom, Q and E to turn, F to fit. An amber label means the agent is waiting on a person.</p>
                <aside ref={ledger} className={`card town-ledger${ledgerOpen ? "" : " closed"}`} aria-label="Tools used">
                    <div className="card-head">
                        <h2 className="grow">
                            Tools used <span className="mono muted">{rows.length}</span>
                        </h2>
                        <button type="button" className="btn ghost sm" aria-expanded={ledgerOpen} onClick={toggleLedger}>
                            {ledgerOpen ? "Hide" : "Show"}
                        </button>
                    </div>
                    {!ledgerOpen ? null : rows.length ? (
                        <ol className="town-tools">
                            {rows.map((s) => (
                                <li key={s.id} className={`${s.active > 0 ? "busy" : ""}${internal(s.id) ? " internal" : ""}`}>
                                    <span className="town-swatch" style={{ background: hexColor(s.color) }} aria-hidden="true" />
                                    <span className="grow truncate">
                                        <strong>{s.name}</strong>
                                        <span className="muted truncate">
                                            {s.lastAction}
                                            {s.lastDetail ? ` · ${s.lastDetail}` : ""}
                                        </span>
                                    </span>
                                    <span className="mono town-count">
                                        {s.calls}
                                        {s.errors ? <em>{s.errors} failed</em> : null}
                                    </span>
                                </li>
                            ))}
                        </ol>
                    ) : (
                        <Empty title="No tools used yet">Each service an agent calls — Jira, Power Platform, Teams and the rest — appears here and gets a building in town the first time it is used.</Empty>
                    )}
                </aside>
            </div>
        </div>
    );
}

/** Service colours belong to the town's buildings, so they come from the town, not from the page's tokens. */
const hexColor = (c: number) => `#${c.toString(16).padStart(6, "0")}`;
