import type { WorldEvent } from "../events/schema.ts";
import { LotManager, SiteSlots, type Lot, type SitePlace } from "../world/layout.ts";
import { NodeId, RoadGraph, pathLength, sampleAlong, type Vec2 } from "../world/pathing.ts";
import { classify, type CallInfo, type Prop, type ServiceDef, type Venue } from "../world/services.ts";

export type { Prop } from "../world/services.ts";

/**
 * The Director turns the event stream into choreography with a sense of timing.
 *
 * Real tool calls can take 5 ms; a worker needs a couple of seconds to cross town. So the Director
 *  - gives every errand a minimum on-screen duration,
 *  - batches bursts (10 quick calls of the same kind become one worker with a ×10 badge),
 *  - caps workers per agent and queues the rest,
 *  - speeds the whole town up when it falls behind (catch-up).
 *
 * Every tool call is classified into a service (Jira, Teams, Files…). A service's building is raised the
 * first time it's used. Fetches (get/list/search) come back carrying something; deliveries
 * (send/create/comment) carry something there.
 *
 * It knows nothing about Three.js: the renderer reads `workers` and drains `fx` every frame.
 */

export type WorkerKind = "errand" | "messenger" | "foreman";
export type Phase = "outbound" | "working" | "returning" | "gone";
export type Pose = "walk" | "work" | "hammer";

export interface Worker {
    id: number;
    agentId: string;
    kind: WorkerKind;
    /** Service id for errands (e.g. "jira"), undefined for messengers and foremen. */
    service?: string;
    venue?: Venue;
    mode?: CallInfo["mode"];
    action?: string;
    detail?: string;
    callIds: string[];
    /** How many tool calls this worker represents (batching). */
    count: number;
    phase: Phase;
    path: Vec2[];
    pathLen: number;
    s: number;
    workT: number;
    failed: boolean;
    carry: Prop;
    pose: Pose;
    x: number;
    z: number;
    face: number;
    /** Advances with distance walked; drives the leg swing. */
    stride: number;
    /** Seconds since spawn, on the director's clock. */
    age: number;
    /** Where the errand goes: `site`, `scaffold`, `board`, or a node id for messengers and foremen. */
    dest: string;
}

export interface Fx {
    kind: "confetti" | "smoke" | "dust" | "rise" | "pack" | "site" | "plane";
    x: number;
    z: number;
    agentId?: string;
    serviceId?: string;
}

export interface DirectorOptions {
    /** Walking speed in world units per second. */
    walkSpeed: number;
    /** Minimum seconds a worker spends at a site, even for a 5 ms call. */
    minWork: number;
    /** Max simultaneous errand workers per agent; further calls batch or queue. */
    maxPerAgent: number;
    /** A new call joins a same-kind worker that left less than this many seconds ago. */
    batchWindow: number;
    /** Max catch-up multiplier when the queue backs up. */
    maxCatchUp: number;
    /** Seconds a finished agent's workshop stays standing before it is packed up. */
    packAfter: number;
}

// Walking speed was raised with the town's size so an errand takes about as long on screen as before.
const DEFAULTS: DirectorOptions = { walkSpeed: 3.4, minWork: 1.1, maxPerAgent: 4, batchWindow: 1.4, maxCatchUp: 4, packAfter: 45 };

const LANE = 0.24;

interface Pending {
    agentId: string;
    info: CallInfo;
    callIds: string[];
}

interface AgentInfo {
    parentId?: string;
    isOrchestrator: boolean;
}

export class Director {
    readonly opts: DirectorOptions;
    readonly lots = new LotManager();
    readonly sites = new SiteSlots();
    /** Service definitions for every site that has been raised, by service id. */
    readonly services = new Map<string, ServiceDef>();
    workers: Worker[] = [];
    /** Global speed multiplier set by the user (pause = 0). */
    speed = 1;
    autoCatchUp = true;

    private fx: Fx[] = [];
    private pending: Pending[] = [];
    private callResult = new Map<string, boolean>();
    private tracked = new Set<string>();
    private agents = new Map<string, AgentInfo>();
    /** Finished agents still standing, with seconds since they finished. */
    private finished = new Map<string, number>();
    private sessionId?: string;
    private nextId = 1;

    constructor(
        private readonly graph: RoadGraph = new RoadGraph(),
        opts: Partial<DirectorOptions> = {},
    ) {
        this.opts = { ...DEFAULTS, ...opts };
    }

    /** Current effective time multiplier, including catch-up. */
    get timeScale(): number {
        return this.speed * this.catchUp;
    }

    get catchUp(): number {
        if (!this.autoCatchUp) return 1;
        return Math.min(this.opts.maxCatchUp, 1 + this.pending.length / 6);
    }

    get queued(): number {
        return this.pending.reduce((n, p) => n + p.callIds.length, 0);
    }

    drainFx(): Fx[] {
        const out = this.fx;
        this.fx = [];
        return out;
    }

    lotOf(agentId: string): Lot | undefined {
        return this.lots.lotOf(agentId);
    }

    siteOf(serviceId: string): SitePlace | undefined {
        return this.sites.placeOf(serviceId);
    }

    onEvent(e: WorldEvent): void {
        switch (e.kind) {
            case "session.start":
                this.sessionId = e.sessionId;
                this.agents.set(e.sessionId, { isOrchestrator: true });
                return;

            case "agent.spawn":
                this.ensureAgent(e.agentId, e.parentId);
                return;

            case "agent.task": {
                this.ensureAgent(e.agentId);
                this.wake(e.agentId);
                const to = this.homeNode(e.agentId);
                const from = this.homeNode(e.fromId);
                if (to && from && to !== from) this.spawn({ agentId: e.fromId, kind: "messenger", from, to, carry: "scroll" });
                return;
            }

            case "agent.result":
            case "agent.done": {
                const info = this.ensureAgent(e.agentId);
                if (info.isOrchestrator) return;
                const lot = this.lots.lotOf(e.agentId);
                if (lot) {
                    this.lots.markFinished(e.agentId, e.t);
                    this.finished.set(e.agentId, 0);
                    this.fx.push({ kind: e.ok ? "confetti" : "smoke", x: lot.x, z: lot.z, agentId: e.agentId });
                }
                const from = this.homeNode(e.agentId);
                const to = this.homeNode(info.parentId ?? this.sessionId ?? "") ?? NodeId.hall;
                if (from) this.spawn({ agentId: e.agentId, kind: "foreman", from, to, carry: e.ok ? "crate" : "none" });
                return;
            }

            case "tool.start": {
                const info = classify(e.tool, e.input);
                if (info.service.venue === "none") return;
                this.ensureAgent(e.agentId);
                this.wake(e.agentId);
                this.request(e.agentId, info, e.callId);
                return;
            }

            case "tool.end":
                if (this.tracked.has(e.callId)) this.callResult.set(e.callId, e.ok);
                return;

            default:
                return;
        }
    }

    /** Advance the choreography by `dt` real seconds. */
    tick(dt: number): void {
        const step = dt * this.timeScale;
        if (step <= 0) return;

        this.dispatchPending();

        for (const w of this.workers) {
            w.age += step;
            if (w.phase === "outbound" || w.phase === "returning") {
                w.s += this.opts.walkSpeed * step;
                w.stride += this.opts.walkSpeed * step;
                if (w.s >= w.pathLen) {
                    w.s = w.pathLen;
                    if (w.phase === "outbound" && w.kind === "errand") {
                        w.phase = "working";
                        w.workT = 0;
                        w.pose = w.venue === "scaffold" ? "hammer" : "work";
                    } else {
                        w.phase = "gone";
                    }
                }
            } else if (w.phase === "working") {
                w.workT += step;
                if (w.workT >= this.opts.minWork && w.callIds.every((id) => this.callResult.has(id))) this.startReturn(w);
            }
            if (w.phase !== "gone") this.place(w);
        }

        this.packUp(step);

        const gone = this.workers.filter((w) => w.phase === "gone");
        if (gone.length) {
            for (const w of gone) for (const id of w.callIds) this.forget(id);
            this.workers = this.workers.filter((w) => w.phase !== "gone");
        }
    }

    /** Per-agent count of errand workers currently out. */
    activeFor(agentId: string): number {
        let n = 0;
        for (const w of this.workers) if (w.agentId === agentId && w.kind === "errand") n++;
        return n;
    }

    // ---------------------------------------------------------------------------

    /** Finished workshops stand for a while, then pack up once nobody is coming or going. */
    private packUp(step: number) {
        for (const [agentId, age] of this.finished) {
            const lot = this.lots.lotOf(agentId);
            if (!lot) {
                this.finished.delete(agentId);
                continue;
            }
            const next = age + step;
            this.finished.set(agentId, next);
            if (next < this.opts.packAfter) continue;
            const door = NodeId.lotDoor(lot.index);
            const busy = this.workers.some((w) => w.phase !== "gone" && (w.agentId === agentId || (!lot.annex && w.dest === door)));
            if (busy) continue;
            this.lots.release(agentId);
            this.finished.delete(agentId);
            this.fx.push({ kind: "pack", x: lot.x, z: lot.z, agentId });
        }
    }

    /** The agent has work again: stop its pack-up timer, and raise its building if it was packed up. */
    private wake(agentId: string) {
        this.finished.delete(agentId);
        this.lots.markActive(agentId);
        const info = this.agents.get(agentId);
        if (info && !info.isOrchestrator && !this.lots.lotOf(agentId)) {
            const lot = this.lots.assign(agentId);
            this.fx.push({ kind: "rise", x: lot.x, z: lot.z, agentId });
        }
    }

    private ensureAgent(agentId: string, parentId?: string): AgentInfo {
        let info = this.agents.get(agentId);
        if (!info) {
            const isOrchestrator = agentId === this.sessionId;
            info = { isOrchestrator, parentId: isOrchestrator ? undefined : (parentId ?? this.sessionId) };
            this.agents.set(agentId, info);
            if (!isOrchestrator) {
                const lot = this.lots.assign(agentId);
                this.fx.push({ kind: "rise", x: lot.x, z: lot.z, agentId });
            }
        } else if (parentId && !info.isOrchestrator) {
            info.parentId = parentId;
        }
        return info;
    }

    /** Where an agent's workers start from: Town Hall for the orchestrator, else its workshop door. */
    private homeNode(agentId: string): string | undefined {
        const info = this.agents.get(agentId);
        if (!info) return undefined;
        if (info.isOrchestrator) return NodeId.hall;
        const lot = this.lots.lotOf(agentId);
        return lot ? NodeId.lotDoor(lot.index) : undefined;
    }

    private destNode(agentId: string, info: CallInfo): { node: string; dest: string } | undefined {
        const venue = info.service.venue;
        if (venue === "site") {
            const place = this.raiseSite(info.service);
            if (place) return { node: NodeId.site(place.slot), dest: "site" };
            // Every site slot is taken: do the errand at the quest board instead.
            return { node: NodeId.board, dest: "board" };
        }
        if (venue === "board") return { node: NodeId.board, dest: "board" };
        if (venue === "scaffold") {
            const lot = this.lots.lotOf(agentId);
            // The orchestrator edits files too; it does so at the quest board on the plaza.
            return lot ? { node: NodeId.scaffold(lot.index), dest: "scaffold" } : { node: NodeId.board, dest: "board" };
        }
        return undefined;
    }

    /** A service's building goes up the first time anyone uses it. */
    private raiseSite(service: ServiceDef): SitePlace | undefined {
        const known = this.sites.placeOf(service.id);
        if (known) return known;
        const place = this.sites.assign(service.id);
        if (place) {
            this.services.set(service.id, service);
            this.fx.push({ kind: "site", x: place.x, z: place.z, serviceId: service.id });
            this.fx.push({ kind: "rise", x: place.x, z: place.z, serviceId: service.id });
        }
        return place;
    }

    private request(agentId: string, info: CallInfo, callId: string) {
        this.tracked.add(callId);
        const same = (w: Worker) => w.service === info.service.id && w.action === info.action && w.mode === info.mode;
        // 1. Join a worker on the same errand that only just left.
        const joinable = this.workers.find(
            (w) => w.agentId === agentId && w.kind === "errand" && same(w) && w.phase === "outbound" && w.age < this.opts.batchWindow,
        );
        if (joinable) {
            joinable.callIds.push(callId);
            joinable.count++;
            if (joinable.detail !== info.detail) joinable.detail = undefined;
            return;
        }
        // 2. Send a new worker if the agent has capacity.
        if (this.activeFor(agentId) < this.opts.maxPerAgent && !this.pending.some((p) => p.agentId === agentId)) {
            this.dispatch(agentId, info, [callId]);
            return;
        }
        // 3. Otherwise queue, merging with a queued request for the same errand.
        const queued = this.pending.find(
            (p) => p.agentId === agentId && p.info.service.id === info.service.id && p.info.action === info.action && p.info.mode === info.mode,
        );
        if (queued) queued.callIds.push(callId);
        else this.pending.push({ agentId, info, callIds: [callId] });
    }

    private dispatchPending() {
        if (!this.pending.length) return;
        const still: Pending[] = [];
        for (const p of this.pending) {
            if (this.activeFor(p.agentId) < this.opts.maxPerAgent) this.dispatch(p.agentId, p.info, p.callIds);
            else still.push(p);
        }
        this.pending = still;
    }

    private dispatch(agentId: string, info: CallInfo, callIds: string[]) {
        const from = this.homeNode(agentId);
        const dest = this.destNode(agentId, info);
        if (!from || !dest) {
            for (const id of callIds) this.forget(id);
            return;
        }
        const carry: Prop = info.mode === "deliver" ? info.service.deliver : "none";
        const w = this.spawn({ agentId, kind: "errand", from, to: dest.node, carry, dest: dest.dest });
        w.service = info.service.id;
        w.venue = info.service.venue;
        w.mode = info.mode;
        w.action = info.action;
        w.detail = callIds.length > 1 ? undefined : info.detail;
        w.callIds = callIds;
        w.count = callIds.length;
    }

    private spawn(o: { agentId: string; kind: WorkerKind; from: string; to: string; carry: Prop; dest?: string }): Worker {
        const path = this.graph.route(o.from, o.to);
        const w: Worker = {
            id: this.nextId++,
            agentId: o.agentId,
            kind: o.kind,
            callIds: [],
            count: 1,
            phase: "outbound",
            path,
            pathLen: pathLength(path),
            s: 0,
            workT: 0,
            failed: false,
            carry: o.carry,
            pose: "walk",
            x: path[0]!.x,
            z: path[0]!.z,
            face: 0,
            stride: 0,
            age: 0,
            dest: o.dest ?? o.to,
        };
        this.place(w);
        this.workers.push(w);
        return w;
    }

    private startReturn(w: Worker) {
        w.failed = w.callIds.some((id) => this.callResult.get(id) === false);
        const service = w.service ? this.services.get(w.service) : undefined;
        if (w.failed) {
            w.carry = "none";
            this.fx.push({ kind: "smoke", x: w.x, z: w.z, agentId: w.agentId });
        } else if (w.mode === "deliver") {
            w.carry = "none";
            const place = w.service ? this.sites.placeOf(w.service) : undefined;
            if (service?.sendOff && place) this.fx.push({ kind: "plane", x: place.x, z: place.z, serviceId: w.service });
        } else {
            w.carry = service?.fetch ?? "box";
        }
        w.path = [...w.path].reverse();
        w.s = 0;
        w.phase = "returning";
        w.pose = "walk";
    }

    private forget(callId: string) {
        this.tracked.delete(callId);
        this.callResult.delete(callId);
    }

    private place(w: Worker) {
        const lane = w.phase === "working" ? 0 : LANE;
        const p = sampleAlong(w.path, w.s, lane);
        w.x = p.x;
        w.z = p.z;
        if (w.phase === "working") {
            // Face the building being worked on (the last path segment's direction).
            const n = w.path.length;
            if (n >= 2) w.face = Math.atan2(w.path[n - 1]!.x - w.path[n - 2]!.x, w.path[n - 1]!.z - w.path[n - 2]!.z);
        } else {
            w.face = p.face;
        }
    }
}
