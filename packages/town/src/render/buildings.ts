import * as THREE from "three";
import type { Director } from "../director/director.ts";
import { scaffoldSide, type Lot } from "../world/layout.ts";
import { isFinished, type Agent, type WorldState } from "../world/model.ts";
import { Kit, Mats } from "./kit.ts";
import type { AgentColors } from "./palette.ts";

/**
 * Agent workshops. One building per agent lot, styled by agent type.
 * They rise when an agent spawns, dim when it finishes, and sink away when the lot is packed up.
 */

export type WorkshopStyle = "observatory" | "drafting" | "workshop" | "inspection" | "cottage";

export function styleFor(type: string): WorkshopStyle {
    const t = type.toLowerCase();
    if (/explor|research|search|scout/.test(t)) return "observatory";
    if (/plan|architect|design/.test(t)) return "drafting";
    if (/review|inspect|audit|qa|complian|security|policy|dlp/.test(t)) return "inspection";
    if (/general|build|implement|code|engineer|fix/.test(t)) return "workshop";
    return "cottage";
}

const WOOD = 0x9c6b43;
const DARK_WOOD = 0x6b4a30;
const POLE = 0x6b6f78;
const DOOR = 0x7a4b2e;
const DIM = new THREE.Color(0x8d8f99);

interface View {
    agentId: string;
    group: THREE.Group;
    body: THREE.Group;
    mats: Mats;
    original: Map<THREE.MeshStandardMaterial, { color: THREE.Color; emissive: number }>;
    scaffold: THREE.Group;
    tank: THREE.Mesh;
    tankMat: THREE.MeshStandardMaterial;
    rise: number;
    dim: number;
    leaving: number;
    labelAt: THREE.Vector3;
}

export class Workshops {
    private views = new Map<string, View>();

    /**
     * @param instant build the first batch of buildings fully risen (used when the theme changes mid-session).
     */
    constructor(
        private readonly scene: THREE.Scene,
        private readonly colors: AgentColors,
        private instant = false,
    ) {}

    dispose(): void {
        for (const v of this.views.values()) {
            this.scene.remove(v.group);
            v.group.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
            v.mats.dispose();
            v.tankMat.dispose();
        }
        this.views.clear();
    }

    /** Positions for labels, keyed by agent id (only buildings still standing). */
    labelAnchors(): Map<string, THREE.Vector3> {
        const out = new Map<string, THREE.Vector3>();
        for (const v of this.views.values()) if (v.leaving === 0) out.set(v.agentId, v.labelAt);
        return out;
    }

    sync(state: WorldState, director: Director, dt: number): void {
        const live = new Set<string>();
        for (const [agentId, lot] of director.lots.entries()) {
            live.add(agentId);
            if (!this.views.has(agentId)) {
                const agent = state.agents[agentId];
                const view = this.build(agentId, agent?.type ?? "unknown", lot);
                if (this.instant) {
                    view.rise = 1;
                    view.body.scale.set(1, 1, 1);
                    view.body.position.y = 0;
                }
                this.views.set(agentId, view);
            }
        }
        this.instant = false;

        const scaffolding = new Set<string>();
        for (const w of director.workers) if (w.dest === "scaffold" && w.phase === "working") scaffolding.add(w.agentId);

        for (const [id, v] of this.views) {
            if (!live.has(id) && v.leaving === 0) v.leaving = 0.0001;
            this.animate(v, state.agents[id], scaffolding.has(id), dt);
            if (v.leaving >= 1) {
                this.scene.remove(v.group);
                v.group.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
                v.mats.dispose();
                this.views.delete(id);
            }
        }
    }

    private animate(v: View, agent: Agent | undefined, scaffolded: boolean, dt: number) {
        // Rise: pop up out of the ground with a little overshoot.
        if (v.rise < 1) {
            v.rise = Math.min(1, v.rise + dt / 1.1);
            const e = easeOutBack(v.rise);
            v.body.scale.set(0.6 + 0.4 * Math.min(1, v.rise * 1.6), Math.max(0.01, e), 0.6 + 0.4 * Math.min(1, v.rise * 1.6));
            v.body.position.y = -0.4 * (1 - v.rise);
        }

        // Dim when finished.
        const target = agent && isFinished(agent) ? (agent.status === "failed" ? 0.75 : 0.55) : 0;
        if (Math.abs(v.dim - target) > 0.001) {
            v.dim += (target - v.dim) * Math.min(1, dt * 1.5);
            for (const [m, o] of v.original) {
                m.color.copy(o.color).lerp(DIM, v.dim);
                if (o.emissive) m.emissiveIntensity = o.emissive * (1 - v.dim);
            }
        }

        // Pack up: sink into the ground.
        if (v.leaving > 0) {
            v.leaving = Math.min(1, v.leaving + dt / 1.2);
            v.body.scale.y = Math.max(0.01, 1 - easeInBack(v.leaving));
            v.body.position.y = -0.5 * v.leaving;
        }

        v.scaffold.visible = scaffolded && v.leaving === 0;

        // Water tower: context usage.
        const ctx = agent?.context;
        const level = ctx ? THREE.MathUtils.clamp(ctx.used / ctx.max, 0.02, 1) : 0.02;
        v.tank.scale.y += (level - v.tank.scale.y) * Math.min(1, dt * 3);
        v.tank.position.y = 1.62 + (1.16 * v.tank.scale.y) / 2;
        v.tankMat.color.setHex(level > 0.9 ? 0xe2533f : level > 0.75 ? 0xf0a23c : 0x4a9be0);
    }

    private build(agentId: string, type: string, lot: Lot): View {
        const mats = new Mats();
        const group = new THREE.Group();
        group.position.set(lot.x, 0, lot.z);
        group.rotation.y = Math.atan2(-lot.x, -lot.z);
        if (lot.annex) {
            group.position.x += Math.cos(((lot.angle + 90) * Math.PI) / 180) * 1.4;
            group.position.z += Math.sin(((lot.angle + 90) * Math.PI) / 180) * 1.4;
            group.scale.setScalar(0.65);
        }
        this.scene.add(group);
        const body = new THREE.Group();
        group.add(body);
        const k = new Kit(mats, body);
        const color = this.colors.of(agentId);
        const style = styleFor(type);

        const height = BUILDERS[style](k, color);

        // Banner in the agent's color.
        k.cyl(0.05, 0.05, 3.4, POLE, -1.9, 1.7, 1.0, body, 5);
        k.box(0.04, 0.5, 0.75, color, -1.9, 3.1, 1.4, body);

        // Water tower behind the building: the context gauge.
        const wt = k.group(1.3, 0, -2.2, body);
        for (const [lx, lz] of [
            [-0.35, -0.35],
            [0.35, -0.35],
            [-0.35, 0.35],
            [0.35, 0.35],
        ])
            k.cyl(0.04, 0.05, 1.6, 0x7a5a42, lx, 0.8, lz, wt, 5);
        const shell = k.cyl(0.58, 0.58, 1.2, mats.get(0xcfe7f5, { transparent: true, opacity: 0.35 }), 0, 2.2, 0, wt, 14);
        shell.castShadow = false;
        const tankMat = new THREE.MeshStandardMaterial({ color: 0x4a9be0, flatShading: true, emissive: 0x4a9be0, emissiveIntensity: 0.2 });
        const tank = k.cyl(0.54, 0.54, 1.16, tankMat, 0, 1.63, 0, wt, 14);
        tank.scale.y = 0.02;
        k.cyl(0.6, 0.6, 0.06, 0x7a5a42, 0, 1.6, 0, wt, 14);
        k.cone(0.7, 0.5, 0x7a5a42, 0, 3.05, 0, wt, 14);

        // Scaffold on the side the Edit workers use (shown while they hammer).
        const side = scaffoldSide(lot.index);
        const scaffold = k.group(side * 2.05, 0, 0, body);
        for (const zz of [-1.1, 0, 1.1]) for (const xx of [-0.3, 0.3]) k.cyl(0.04, 0.04, 2.4, 0xc9935a, xx, 1.2, zz, scaffold, 5);
        for (const yy of [0.9, 1.8]) k.box(0.75, 0.07, 2.4, 0xc9935a, 0, yy, 0, scaffold);
        scaffold.visible = false;

        const original = new Map<THREE.MeshStandardMaterial, { color: THREE.Color; emissive: number }>();
        for (const m of mats.all()) original.set(m, { color: m.color.clone(), emissive: m.emissiveIntensity * (m.emissive.getHex() ? 1 : 0) });

        body.scale.set(0.6, 0.01, 0.6);
        const labelAt = new THREE.Vector3(group.position.x, (height + 0.5) * group.scale.y, group.position.z);
        return { agentId, group, body, mats, original, scaffold, tank, tankMat, rise: 0, dim: 0, leaving: 0, labelAt };
    }
}

const BUILDERS: Record<WorkshopStyle, (k: Kit, color: number) => number> = {
    observatory(k) {
        const lit = k.mats.glow(0xffe2a0, 0.5);
        k.cyl(1.7, 1.8, 0.3, 0xcfc6b6, 0, 0.15, 0, undefined, 16);
        k.cyl(1.5, 1.5, 2.2, 0xe4ebf5, 0, 1.4, 0, undefined, 16);
        k.mesh(new THREE.SphereGeometry(1.55, 16, 10, 0, Math.PI * 2, 0, Math.PI / 2), 0x9db8de, 0, 2.5, 0);
        k.box(0.35, 1.0, 1.4, 0x2b3550, 0, 3.3, 0.55).rotation.x = -0.6;
        k.cyl(0.22, 0.3, 2.2, 0x55607a, 0, 3.5, 0.9).rotation.x = 0.9;
        k.box(0.9, 1.2, 0.05, DOOR, 0, 0.85, 1.5);
        for (const a of [-0.6, 0.6]) {
            const w = k.box(0.4, 0.5, 0.05, lit, Math.sin(a) * 1.5, 1.7, Math.cos(a) * 1.5);
            w.rotation.y = a;
        }
        return 4.4;
    },
    drafting(k, color) {
        const lit = k.mats.glow(0xbfe8ff, 0.5);
        k.box(3.2, 2.4, 2.6, 0xf5efe4, 0, 1.2, 0);
        k.gable(3.2, 2.6, 1.4, 2.4, color);
        for (const o of [-0.8, 0.8]) k.box(1.0, 1.1, 0.05, lit, o, 1.45, 1.32);
        k.box(0.8, 1.2, 0.05, DOOR, 0, 0.6, 1.32);
        for (const s of [-1, 1]) k.cyl(0.04, 0.04, 1.8, 0x8a6a4a, 2.0, 0.9, s, undefined, 5);
        k.box(0.02, 0.02, 2.0, 0xffffff, 2.0, 1.75, 0);
        k.box(0.03, 0.9, 1.2, k.mats.glow(0x3d7ab8, 0.4), 2.0, 1.28, 0);
        return 4.2;
    },
    workshop(k) {
        const lit = k.mats.glow(0xffe2a0, 0.5);
        k.box(3.2, 2.1, 2.7, 0xe9d3b0, 0, 1.05, 0);
        k.gable(3.2, 2.7, 1.3, 2.1, 0xd9733f);
        k.box(0.5, 1.6, 0.5, 0xa2604a, 0.9, 3.0, -0.6);
        k.windows(3.0, 2.7, 1.3, 3, lit, undefined, -1);
        k.box(0.45, 0.5, 0.05, lit, -0.6, 1.4, 1.37);
        k.box(0.8, 1.2, 0.05, DOOR, 0.9, 0.6, 1.37);
        k.box(1.3, 0.12, 0.6, WOOD, -0.6, 0.75, 2.0);
        for (const s of [-1, 1]) k.box(0.1, 0.75, 0.5, DARK_WOOD, -0.6 + s * 0.55, 0.37, 2.0);
        return 3.8;
    },
    inspection(k, color) {
        const lit = k.mats.glow(0xffe2a0, 0.5);
        k.box(2.6, 0.2, 2.4, 0xcfc6b6, 0, 0.1, 0);
        k.box(2.2, 1.9, 2.0, 0xdfe8d8, 0, 1.15, 0);
        k.box(2.5, 0.2, 2.3, color, 0, 2.2, 0);
        k.box(1.3, 0.7, 0.05, lit, 0, 1.4, 1.02);
        k.box(1.5, 0.1, 0.4, WOOD, 0, 1.0, 1.2);
        const mg = k.group(0, 2.9, 0);
        k.mesh(new THREE.TorusGeometry(0.45, 0.08, 8, 20), color, 0, 0.1, 0, mg);
        k.mesh(new THREE.CircleGeometry(0.42, 20), k.mats.get(0xcfefff, { transparent: true, opacity: 0.6, side: THREE.DoubleSide }), 0, 0.1, 0, mg);
        k.cyl(0.07, 0.07, 0.6, DARK_WOOD, 0.4, -0.3, 0, mg, 6).rotation.z = 0.7;
        return 3.8;
    },
    cottage(k, color) {
        const lit = k.mats.glow(0xffe2a0, 0.5);
        k.box(2.6, 1.8, 2.3, 0xf1e4cc, 0, 0.9, 0);
        k.gable(2.6, 2.3, 1.2, 1.8, color);
        k.windows(2.4, 2.3, 1.1, 2, lit);
        k.box(0.7, 1.1, 0.05, DOOR, 0.0, 0.55, 1.17);
        return 3.3;
    },
};

function easeOutBack(t: number) {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

function easeInBack(t: number) {
    const c1 = 1.70158;
    return (c1 + 1) * t * t * t - c1 * t * t;
}
