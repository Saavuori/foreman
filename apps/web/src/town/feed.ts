import { ForemanTranslator, type ForemanAgent, type ForemanRun, type ForemanRunEvent, type ForemanWorkItem, type TownView, type WorldEvent } from "@foreman/town";
import { onTopic, rpc } from "../api.ts";

/**
 * Keep a town fed from Foreman: agents, runs, each run's events and the work queue, all through
 * capabilities and the live topics. Returns a function that stops it.
 *
 * Runs already under way when the town opens are joined where they are, not replayed. A run that
 * started and finished between two refreshes is still shown, from its events.
 */
export function startTownFeed(view: TownView): () => void {
    const tr = new ForemanTranslator();
    const openedAt = Date.now();
    let stopped = false;
    const push = (events: WorldEvent[]) => {
        if (!stopped && events.length) view.push(events);
    };
    push(tr.start());

    // One pull at a time per run, in order, so events are never translated twice or out of order.
    const chains = new Map<string, Promise<void>>();
    const pull = (runId: string): Promise<void> => {
        const next = (chains.get(runId) ?? Promise.resolve()).then(() => pullAll(runId)).catch(() => undefined);
        chains.set(runId, next);
        return next;
    };
    async function pullAll(runId: string) {
        for (;;) {
            if (stopped) return;
            const page = await rpc<{ events: ForemanRunEvent[]; nextAfterSeq: number | null }>("runs.events", { runId, afterSeq: tr.cursor(runId), limit: 500 });
            push(tr.events(runId, page.events));
            if (page.nextAfterSeq === null) return;
        }
    }
    async function lastSeq(runId: string): Promise<number> {
        let after = 0;
        for (;;) {
            const page = await rpc<{ events: ForemanRunEvent[]; nextAfterSeq: number | null }>("runs.events", { runId, afterSeq: after, limit: 1000 });
            after = page.events.at(-1)?.seq ?? after;
            if (page.nextAfterSeq === null) return after;
        }
    }

    const followed = new Map<string, () => void>();
    const follow = (runId: string) => {
        if (followed.has(runId)) return;
        followed.set(runId, onTopic(`run:${runId}`, () => void pull(runId)));
        void pull(runId);
    };
    const unfollow = (runId: string) => {
        followed.get(runId)?.();
        followed.delete(runId);
        chains.delete(runId);
    };

    const terminal = (r: ForemanRun) => r.status === "succeeded" || r.status === "failed" || r.status === "cancelled";
    let first = true;
    let refreshing = false;
    let dirty = false;
    async function refreshRuns() {
        if (refreshing) {
            dirty = true;
            return;
        }
        refreshing = true;
        try {
            const runs = await rpc<ForemanRun[]>("runs.list", { limit: 40 });
            for (const run of [...runs].reverse()) {
                if (stopped) return;
                if (first) {
                    if (!terminal(run)) {
                        push(tr.joinRun(run, await lastSeq(run.id)));
                        follow(run.id);
                    }
                    continue;
                }
                const isNew = !tr.following(run.id) && !followed.has(run.id);
                if (terminal(run)) {
                    if (followed.has(run.id)) {
                        // Finish its story before the result: the last events, then the crate.
                        await pull(run.id);
                        push(tr.run(run));
                        unfollow(run.id);
                    } else if (isNew && run.createdAt && Date.parse(run.createdAt) >= openedAt && tr.cursor(run.id) === 0) {
                        // Started and finished between two refreshes: play it from its events.
                        push(tr.run({ ...run, status: "running" }));
                        await pullAll(run.id);
                        push(tr.run(run));
                    }
                    continue;
                }
                push(tr.run(run));
                if (tr.following(run.id)) follow(run.id);
            }
            first = false;
        } catch {
            /* the next published topic retries */
        } finally {
            refreshing = false;
            if (dirty && !stopped) {
                dirty = false;
                void refreshRuns();
            }
        }
    }

    const refreshAgents = () =>
        rpc<ForemanAgent[]>("agents.list", {})
            .then((list) => push(tr.agents(list)))
            .catch(() => undefined);
    const refreshWork = () =>
        rpc<ForemanWorkItem[]>("work.list", { finishedWithinHours: 1, limit: 100 })
            .then((items) => push(tr.work(items)))
            .catch(() => undefined);

    const off = [onTopic("run", () => void refreshRuns()), onTopic("agents", () => void refreshAgents()), onTopic("work", () => void refreshWork())];
    void refreshAgents()
        .then(refreshWork)
        .then(refreshRuns);

    return () => {
        stopped = true;
        off.forEach((fn) => fn());
        for (const runId of [...followed.keys()]) unfollow(runId);
    };
}
