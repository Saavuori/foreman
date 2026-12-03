import * as THREE from "three";
import { Director } from "./director/director.ts";
import type { WorldEvent } from "./events/schema.ts";
import { Workshops } from "./render/buildings.ts";
import { IsoCamera } from "./render/camera.ts";
import { FxLayer } from "./render/fx.ts";
import { hex } from "./render/kit.ts";
import { LabelLayer, LabelPriority, escapeHtml, type LabelSpec } from "./render/labels.ts";
import { AgentColors } from "./render/palette.ts";
import { WINTER, type WorldLook } from "./render/theme.ts";
import { Town } from "./render/town.ts";
import { WorkerLayer } from "./render/workers.ts";
import { initialState, isFinished, reduce, type Agent, type ServiceUse, type WorldState } from "./world/model.ts";
import { ISLAND_R } from "./world/layout.ts";
import { RoadGraph } from "./world/pathing.ts";

/**
 * The town, mounted into an element: renderer, camera, animation loop and labels.
 * Feed it town events with `push`; it owns nothing else. Call `dispose` when the page goes away.
 */

export interface TownViewOptions {
    look: WorldLook;
    /** Name shown over the central building. */
    orchestratorName?: string;
}

/** Height on screen, beyond the island's flat ellipse, for the tallest buildings above it and its rim below. */
const FRAME_RISE = 7;

const STATUS_TEXT: Record<Agent["status"], string> = {
    thinking: "thinking…",
    working: "working",
    waiting: "waiting on a person",
    idle: "idle",
    done: "done ✓",
    failed: "failed ✗",
};

export class TownView {
    private readonly renderer: THREE.WebGLRenderer;
    private readonly scene = new THREE.Scene();
    private readonly hemi = new THREE.HemisphereLight(0xfff6e5, 0x8a9bb8, 1.25);
    private readonly sun = new THREE.DirectionalLight(0xfff1d6, 2.4);
    private readonly cam: IsoCamera;
    private readonly graph = new RoadGraph();
    private readonly colors = new AgentColors();
    private readonly director: Director;
    private readonly fx: FxLayer;
    private readonly labels: LabelLayer;
    private readonly labelRoot: HTMLDivElement;
    private readonly resizer: ResizeObserver;
    private town: Town;
    private workshops: Workshops;
    private workers: WorkerLayer;
    private state: WorldState = initialState();
    private currentLook: WorldLook;
    private frameId = 0;
    private last = performance.now();
    private animTime = 0;
    private dustBudget = 0;

    constructor(
        private readonly host: HTMLElement,
        private readonly options: TownViewOptions,
    ) {
        this.currentLook = options.look;
        this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        this.renderer.shadowMap.enabled = true;
        this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.domElement.setAttribute("role", "img");
        this.renderer.domElement.setAttribute("aria-label", "The town: agents at work, with a worker for every tool call");
        host.appendChild(this.renderer.domElement);
        this.labelRoot = document.createElement("div");
        this.labelRoot.className = "town-labels";
        host.appendChild(this.labelRoot);

        this.scene.add(this.hemi);
        this.sun.position.set(18, 34, 8);
        this.sun.castShadow = true;
        this.sun.shadow.mapSize.set(2048, 2048);
        const reach = ISLAND_R + 9;
        Object.assign(this.sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 1, far: 120 });
        this.sun.shadow.bias = -0.0004;
        this.sun.shadow.normalBias = 0.03;
        this.scene.add(this.sun);

        this.cam = new IsoCamera(this.renderer.domElement);
        this.cam.frameIsland(ISLAND_R, FRAME_RISE);
        this.director = new Director(this.graph);
        this.fx = new FxLayer(this.scene);
        this.town = new Town(this.scene, this.graph, this.currentLook);
        this.workshops = new Workshops(this.scene, this.colors);
        this.workers = new WorkerLayer(this.scene, this.colors, this.currentLook);
        this.labels = new LabelLayer(this.labelRoot, this.cam);
        this.applyAtmosphere();

        this.resizer = new ResizeObserver(() => this.resize());
        this.resizer.observe(host);
        this.resize();
        this.frameId = requestAnimationFrame(this.frame);
    }

    /** Feed town events, in order. */
    push(events: readonly WorldEvent[]): void {
        for (const e of events) {
            this.state = reduce(this.state, e);
            if (e.kind === "session.start") this.colors.setOrchestrator(e.sessionId);
            this.director.onEvent(e);
        }
    }

    get look(): WorldLook {
        return this.currentLook;
    }

    /** Every service the agents have used, in first-use order. */
    servicesUsed(): ServiceUse[] {
        return this.state.serviceOrder.map((id) => this.state.services[id]!);
    }

    /** Agent colour (as CSS) for anything drawn next to the town, such as a legend. */
    colorOf(agentId: string): string {
        return hex(this.colors.of(agentId));
    }

    /** Show the whole town again after the viewer has panned or zoomed. */
    fit(): void {
        this.cam.fit();
    }

    /** Size in pixels of a panel over the town's top-right corner (0 × 0 for none); the fitted view keeps clear of it. */
    setOverlay(width: number, height: number): void {
        this.cam.setOverlay(width, height);
    }

    set labelsVisible(on: boolean) {
        this.labels.visible = on;
    }

    /** Swap the look mid-session. The choreography carries on untouched; buildings come back fully built. */
    setLook(next: WorldLook): void {
        this.currentLook = next;
        this.town.dispose();
        this.town = new Town(this.scene, this.graph, next);
        for (const [id, place] of this.director.sites.entries()) {
            const service = this.director.services.get(id);
            if (service) this.town.ensureSite(service, place, true);
        }
        this.workshops.dispose();
        this.workshops = new Workshops(this.scene, this.colors, true);
        this.workers.dispose();
        this.workers = new WorkerLayer(this.scene, this.colors, next);
        this.applyAtmosphere();
    }

    dispose(): void {
        cancelAnimationFrame(this.frameId);
        this.resizer.disconnect();
        this.cam.dispose();
        this.town.dispose();
        this.workshops.dispose();
        this.workers.dispose();
        this.renderer.dispose();
        this.renderer.domElement.remove();
        this.labelRoot.remove();
        this.host.style.background = "";
    }

    // ---------------------------------------------------------------------------

    private applyAtmosphere() {
        const l = this.currentLook;
        const t = l.theme.light;
        // Snow reads as snow only under cool light.
        this.hemi.color.setHex(l.christmas ? 0xf2f5ff : t.sky);
        this.hemi.groundColor.setHex(t.ground);
        this.hemi.intensity = t.hemi;
        this.sun.color.setHex(l.christmas ? 0xfff6ec : t.sun);
        this.sun.intensity = t.sunIntensity;
        this.host.style.background = l.christmas ? WINTER.sky[l.theme.id] : l.theme.sky;
        this.fx.setSnow(l.christmas);
    }

    private resize() {
        const w = this.host.clientWidth;
        const h = this.host.clientHeight;
        if (!w || !h) return;
        this.renderer.setSize(w, h);
        this.cam.resize(w, h);
    }

    private frame = (now: number) => {
        const dt = Math.min(0.1, (now - this.last) / 1000);
        this.last = now;
        const d = this.director;
        const scaled = dt * d.timeScale;
        this.animTime += scaled;

        d.tick(dt);
        for (const f of d.drainFx()) {
            if (f.kind === "site" && f.serviceId) {
                const service = d.services.get(f.serviceId);
                const place = d.siteOf(f.serviceId);
                if (service && place) this.town.ensureSite(service, place);
            } else {
                this.fx.spawn(f);
            }
        }
        // Footstep dust, budgeted so a crowd does not flood the particle pool.
        this.dustBudget = Math.min(6, this.dustBudget + dt * 25);
        for (const w of d.workers) {
            if (this.dustBudget < 1) break;
            if (w.phase !== "working" && Math.random() < scaled * 1.5) {
                this.fx.spawn({ kind: "dust", x: w.x, z: w.z });
                this.dustBudget--;
            }
        }

        this.workshops.sync(this.state, d, scaled);
        const orch = this.state.sessionId ? this.state.agents[this.state.sessionId] : undefined;
        const busy = Object.values(this.state.agents).some((a) => !isFinished(a) && (a.status === "working" || a.status === "thinking" || a.active > 0));
        this.town.update(this.animTime, scaled, !!orch && busy);
        this.town.setPlan(this.state.plan);
        this.workers.update(d.workers, this.animTime, !this.labels.visible);
        this.fx.update(scaled);
        this.cam.update(dt);
        this.renderer.render(this.scene, this.cam.camera);
        this.labels.update(this.labelSpecs());
        this.frameId = requestAnimationFrame(this.frame);
    };

    private labelSpecs(): Map<string, LabelSpec> {
        const specs = new Map<string, LabelSpec>();
        const s = this.state;
        const orch = s.sessionId ? s.agents[s.sessionId] : undefined;
        if (orch) {
            const busy = Object.values(s.agents).some((a) => !a.isOrchestrator && !isFinished(a) && a.status !== "idle");
            specs.set("hall", {
                at: this.town.hallLabelAt,
                html: pill(this.options.orchestratorName ?? "Orchestrator", `${this.currentLook.theme.hallName} · ${busy ? "handing out work" : "quiet"}`, this.colorOf(orch.id)),
                priority: LabelPriority.hall,
            });
        }
        for (const [agentId, at] of this.workshops.labelAnchors()) {
            const a = s.agents[agentId];
            if (!a) continue;
            const sub = `${STATUS_TEXT[a.status]}${a.errors ? ` · ${a.errors} failed` : ""}`;
            const cls = a.status === "waiting" ? "waiting" : isFinished(a) || a.status === "idle" ? "quiet" : "";
            const priority = a.status === "waiting" ? LabelPriority.waiting : LabelPriority.agent;
            specs.set(`agent:${agentId}`, { at, html: pill(a.name, sub, this.colorOf(agentId)), cls, priority });
        }
        for (const [id, site] of this.town.sites) {
            const use = s.services[id];
            const sub = use ? `${use.calls} call${use.calls === 1 ? "" : "s"}${use.errors ? ` · ${use.errors} failed` : ""}` : "";
            specs.set(`site:${id}`, { at: site.labelAt, html: pill(site.service.name, sub, hex(site.service.color)), cls: `svc${use && use.active > 0 ? " busy" : ""}`, priority: LabelPriority.service });
        }
        // A tag over every worker saying what it is doing.
        let tags = 0;
        for (const w of this.director.workers) {
            if (tags++ >= 40) break;
            let text: string;
            let cls = "task";
            if (w.kind === "messenger") {
                const to = s.agents[this.agentAtLot(w.dest) ?? ""]?.name;
                text = to ? `work for ${escapeHtml(to)}` : "new work";
            } else if (w.kind === "foreman") {
                text = w.carry === "crate" ? "result ✓" : "failed ✗";
                cls += w.carry === "crate" ? " ok" : " fail";
            } else {
                const count = w.count > 1 ? `<b>×${w.count}</b> ` : "";
                const detail = w.detail ? ` · <b>${escapeHtml(w.detail)}</b>` : "";
                const action = escapeHtml(w.action ?? "");
                if (w.phase === "returning") {
                    text = `${w.failed ? "✗" : "✓"} ${count}${action}`;
                    cls += w.failed ? " fail" : " ok";
                } else {
                    text = `${count}${action}${detail}`;
                }
            }
            specs.set(`w:${w.id}`, {
                at: new THREE.Vector3(w.x, 2.15, w.z),
                html: `<div class="pill"><span class="dot" style="background:${this.colorOf(w.agentId)}"></span>${text}</div>`,
                cls,
                priority: LabelPriority.workerTag,
            });
        }
        if (s.plan.length) {
            const inHand = s.plan.filter((p) => !p.done).length;
            specs.set("board", { at: this.town.boardLabelAt, html: `<div class="pill">Quest board · ${inHand} ticket${inHand === 1 ? "" : "s"} in hand</div>`, cls: "site", priority: LabelPriority.board });
        }
        return specs;
    }

    private agentAtLot(node: string): string | undefined {
        if (!node.startsWith("lot:")) return undefined;
        const index = Number(node.split(":")[1]);
        for (const [id, lot] of this.director.lots.entries()) if (lot.index === index) return id;
        return undefined;
    }
}

function pill(name: string, sub: string, color: string): string {
    return `<div class="pill"><div class="t"><span class="dot" style="background:${color}"></span>${escapeHtml(name)}</div>${sub ? `<div class="s">${escapeHtml(sub)}</div>` : ""}</div>`;
}
