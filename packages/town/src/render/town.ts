import * as THREE from "three";
import type { PlanItem } from "../events/schema.ts";
import { ISLAND_R, LOT_COUNT, LOT_R, PLAZA_R, QUEST_BOARD, RING_R, SITE_COUNT, SITE_R, lotAngle, polar, siteAngle, type SitePlace } from "../world/layout.ts";
import type { RoadGraph, RoadSegment } from "../world/pathing.ts";
import type { ServiceDef, SiteStyle } from "../world/services.ts";
import { mulberry32, range } from "../util/rng.ts";
import { Kit, Mats, glowSprite, hex } from "./kit.ts";
import { INK } from "./palette.ts";
import { WINTER, type WorldLook } from "./theme.ts";

/** The town: island, roads, Town Hall, quest board and scenery, plus service sites raised as they're first used. */

const WALL = 0xf4e8d2;
const WOOD = 0x9c6b43;
const DARK_WOOD = 0x6b4a30;
const POLE = 0x6b6f78;

export interface SiteView {
    service: ServiceDef;
    group: THREE.Group;
    /** World-space anchor for the site's label. */
    labelAt: THREE.Vector3;
    rise: number;
}

/** Label height above each site style. */
const LABEL_Y: Record<SiteStyle, number> = {
    library: 3.6,
    mine: 3.0,
    forge: 5.2,
    proving: 2.6,
    harbor: 3.0,
    warehouse: 3.2,
    "ticket-office": 4.2,
    academy: 4.2,
    "power-station": 4.0,
    "message-tower": 5.6,
    "post-office": 3.8,
    portal: 3.4,
};

export class Town {
    readonly group = new THREE.Group();
    readonly sites = new Map<string, SiteView>();
    readonly hallLabelAt = new THREE.Vector3(0, 11.9, 0);
    readonly boardLabelAt: THREE.Vector3;

    private readonly kit: Kit;
    private readonly mats = new Mats();
    private beacon!: { core: THREE.Mesh; halo: THREE.Sprite; light: THREE.PointLight };
    private balloons: THREE.Group[] = [];
    private blinkers: THREE.Mesh[] = [];
    private swirls: THREE.Mesh[] = [];
    private readonly graph: RoadGraph;
    private notes!: THREE.Group;
    private blocked: [number, number, number][] = [];
    private rng = mulberry32(11);
    private planKey = "";
    private readonly look: WorldLook;
    private readonly ground: WorldLook["theme"]["ground"];
    /** Christmas lights in two banks that twinkle in turn. */
    private twinkle: THREE.MeshStandardMaterial[][] = [[], []];
    private lava: THREE.MeshStandardMaterial[] = [];

    constructor(
        private readonly scene: THREE.Scene,
        graph: RoadGraph,
        look: WorldLook,
    ) {
        scene.add(this.group);
        this.graph = graph;
        this.look = look;
        const g = look.theme.ground;
        this.ground = look.christmas
            ? { ...g, grass: WINTER.grass, grassEdge: WINTER.grassEdge, plaza: WINTER.plaza, road: WINTER.road, path: WINTER.path }
            : g;
        this.kit = new Kit(this.mats, this.group);
        this.island();
        this.roads(graph);
        if (look.theme.hall === "lab-tower") this.labTower();
        else this.townHall();
        this.boardLabelAt = this.questBoard();
        this.reserveLots();
        this.reserveSites();
        if (look.christmas) this.christmasTree();
        this.scatter();
        this.clouds();
        if (look.theme.backdrop === "volcano") this.volcano();
    }

    /** Remove the town from the scene and free its GPU resources. */
    dispose(): void {
        this.scene.remove(this.group);
        this.group.traverse((o) => {
            const m = o as THREE.Mesh;
            m.geometry?.dispose();
            if (o instanceof THREE.Sprite) o.material.dispose();
        });
        this.mats.dispose();
        for (const bank of this.twinkle) for (const m of bank) m.dispose();
    }

    /** Beacon pulse speaks for the orchestrator: bright and quick when busy, dim when idle. */
    update(time: number, dt: number, orchestratorBusy: boolean): void {
        const pulse = orchestratorBusy ? 0.75 + 0.25 * Math.sin(time * 5) : 0.25;
        (this.beacon.core.material as THREE.MeshStandardMaterial).emissiveIntensity = 0.6 + pulse * 2.4;
        this.beacon.halo.material.opacity = 0.25 + pulse * 0.6;
        this.beacon.halo.scale.setScalar(4 + pulse * 2.5);
        this.beacon.light.intensity = 4 + pulse * 16;

        for (const b of this.balloons) {
            b.position.y = Math.sin(time * 0.9) * 0.25;
            b.rotation.y = Math.sin(time * 0.3) * 0.2;
        }
        for (const [i, b] of this.blinkers.entries()) b.visible = Math.sin(time * 4 + i) > -0.2;
        for (const v of this.sites.values()) {
            if (v.rise >= 1) continue;
            v.rise = Math.min(1, v.rise + dt / 1.1);
            const t = v.rise - 1;
            v.group.scale.set(0.6 + 0.4 * v.rise, Math.max(0.01, 1 + 2.70158 * t * t * t + 1.70158 * t * t), 0.6 + 0.4 * v.rise);
        }
        const blink = Math.sin(time * 2.2);
        for (const m of this.twinkle[0]!) m.emissiveIntensity = 1.2 + blink * 1.0;
        for (const m of this.twinkle[1]!) m.emissiveIntensity = 1.2 - blink * 1.0;
        for (const m of this.lava) m.emissiveIntensity = 1.6 + Math.sin(time * 1.7) * 0.5;
        for (const [i, s] of this.swirls.entries()) {
            s.rotation.z = time * (1.5 + i * 0.4);
            const k = 1 + Math.sin(time * 3 + i) * 0.06;
            s.scale.set(0.95 * k, 1.5 * k, 1);
        }
    }

    setPlan(items: readonly PlanItem[]): void {
        const key = items.map((i) => `${i.id}:${i.done}`).join("|");
        if (key === this.planKey) return;
        this.planKey = key;
        this.notes.clear();
        const shown = items.slice(0, 8);
        shown.forEach((item, i) => {
            const col = i % 4;
            const row = Math.floor(i / 4);
            const x = -0.75 + col * 0.5;
            const y = 1.55 - row * 0.5;
            for (const face of [1, -1]) {
                const n = this.kit.box(0.4, 0.34, 0.02, item.done ? 0xd9f2cf : 0xfff4c2, x, y, face * 0.07, this.notes);
                n.rotation.z = ((i * 37) % 10) / 50 - 0.1;
                if (item.done) this.kit.sph(0.06, 0x4f9a5a, x + 0.1, y - 0.07, face * 0.09, this.notes, 6);
            }
        });
    }

    // ---------------------------------------------------------------------------

    private block(x: number, z: number, r: number) {
        this.blocked.push([x, z, r]);
    }

    private free(x: number, z: number, r: number) {
        return this.blocked.every(([bx, bz, br]) => Math.hypot(x - bx, z - bz) > r + br);
    }

    private island() {
        const k = this.kit;
        const gr = this.ground;
        k.mesh(new THREE.CylinderGeometry(ISLAND_R, ISLAND_R, 0.8, 48), gr.grass, 0, -0.4, 0).castShadow = false;
        k.mesh(new THREE.CylinderGeometry(ISLAND_R + 0.05, ISLAND_R - 0.4, 0.9, 48), gr.grassEdge, 0, -1.2, 0);
        k.mesh(new THREE.CylinderGeometry(ISLAND_R - 0.4, ISLAND_R - 1.3, 1.6, 48), gr.dirt, 0, -2.4, 0);

        // The rock under the island grows with it, so a wider island does not look like a plate.
        const depth = ISLAND_R * 0.6;
        const g = new THREE.ConeGeometry(ISLAND_R - 1.3, depth, 20, 4, true).toNonIndexed();
        const p = g.getAttribute("position");
        const jitter = new Map<string, [number, number, number]>();
        for (let i = 0; i < p.count; i++) {
            const key = `${p.getX(i).toFixed(2)},${p.getY(i).toFixed(2)},${p.getZ(i).toFixed(2)}`;
            if (!jitter.has(key)) {
                const atRim = p.getY(i) > depth / 2 - 0.1;
                jitter.set(key, atRim ? [0, 0, 0] : [range(this.rng, -1, 1), range(this.rng, -0.6, 0.6), range(this.rng, -1, 1)]);
            }
            const [dx, dy, dz] = jitter.get(key)!;
            p.setXYZ(i, p.getX(i) + dx, p.getY(i) + dy, p.getZ(i) + dz);
        }
        g.computeVertexNormals();
        const rock = k.mesh(g, gr.rock, 0, -3.2 - depth / 2, 0);
        rock.rotation.x = Math.PI;

        // Floating rocks, just off the island's edge.
        for (const [a, out, y, s] of [
            [200, 5, -6, 1.4],
            [120, 4, -9, 0.9],
            [300, 6, -4, 1.1],
            [20, 7, -11, 0.8],
        ] as [number, number, number, number][]) {
            const [x, z] = polar(a, ISLAND_R + out);
            k.mesh(new THREE.DodecahedronGeometry(s, 0), gr.rock, x, y, z);
            k.mesh(new THREE.CylinderGeometry(s * 0.9, s * 0.9, 0.3, 8), gr.grass, x, y + s * 0.75, z);
        }
    }

    private roads(graph: RoadGraph) {
        const k = this.kit;
        const flat = (m: THREE.Mesh) => {
            m.castShadow = false;
            return m;
        };
        flat(k.mesh(new THREE.CylinderGeometry(PLAZA_R, PLAZA_R, 0.14, 48), this.ground.plaza, 0, 0.07, 0));
        flat(k.mesh(new THREE.CylinderGeometry(PLAZA_R + 0.2, PLAZA_R + 0.2, 0.1, 48), this.ground.plazaEdge, 0, 0.05, 0));
        const ring = flat(k.mesh(new THREE.RingGeometry(RING_R - 0.6, RING_R + 0.6, 96), this.ground.road, 0, 0.06, 0));
        ring.rotation.x = -Math.PI / 2;
        this.block(0, 0, PLAZA_R + 0.6);
        for (let a = 0; a < 360; a += 6) {
            const [x, z] = polar(a, RING_R);
            this.block(x, z, 0.9);
        }

        // Site spokes are drawn when their site goes up, but their ground is kept clear from the start.
        for (const seg of graph.segments) {
            if (seg.slot === undefined) this.drawSegment(seg);
            const len = Math.hypot(seg.b.x - seg.a.x, seg.b.z - seg.a.z);
            for (let i = 0; i <= len; i += 1) {
                const f = i / len;
                this.block(seg.a.x + (seg.b.x - seg.a.x) * f, seg.a.z + (seg.b.z - seg.a.z) * f, 0.8);
            }
        }
    }

    private drawSegment(seg: RoadSegment) {
        const len = Math.hypot(seg.b.x - seg.a.x, seg.b.z - seg.a.z);
        const w = seg.kind === "road" ? 1.1 : 0.8;
        const m = this.kit.box(
            w,
            0.1,
            len + 0.2,
            seg.kind === "road" ? this.ground.road : this.ground.path,
            (seg.a.x + seg.b.x) / 2,
            0.055,
            (seg.a.z + seg.b.z) / 2,
        );
        m.castShadow = false;
        m.rotation.y = Math.atan2(seg.b.x - seg.a.x, seg.b.z - seg.a.z);
    }

    private townHall() {
        const k = this.kit;
        const g = k.group(0, 0.14, 0);
        g.rotation.y = Math.PI / 4;
        const roof = 0xc9553f;
        k.box(4.8, 1.8, 4.8, WALL, 0, 0.9, 0, g);
        k.box(5.3, 0.28, 5.3, roof, 0, 1.92, 0, g);
        k.box(3.6, 1.5, 3.6, WALL, 0, 2.8, 0, g);
        k.box(4.1, 0.26, 4.1, roof, 0, 3.66, 0, g);
        k.box(1.8, 4.0, 1.8, 0xefe1c6, 0, 5.8, 0, g);
        k.cone(1.65, 2.1, roof, 0, 8.85, 0, g, 4).rotation.y = Math.PI / 4;

        const winLit = this.mats.glow(0xffe2a0, 0.6);
        for (let f = 0; f < 4; f++) {
            const face = k.group(0, 0, 0, g);
            face.rotation.y = (f * Math.PI) / 2;
            k.box(0.9, 1.2, 0.05, DARK_WOOD, 0, 0.6, 2.42, face);
            for (const o of [-1.5, 1.5]) k.box(0.5, 0.7, 0.05, winLit, o, 1.0, 2.42, face);
            for (const o of [-1, 0, 1]) k.box(0.42, 0.55, 0.05, 0x3d5a80, o, 2.85, 1.82, face);
            const clock = k.cyl(0.58, 0.58, 0.08, 0xfffaf0, 0, 6.7, 0.92, face, 20);
            clock.rotation.x = Math.PI / 2;
            k.box(0.06, 0.42, 0.03, INK, 0, 6.85, 0.98, face);
            k.box(0.32, 0.06, 0.03, INK, 0.12, 6.7, 0.98, face);
        }
        for (const [x, z, c] of [
            [-2.4, 2.4, 0x5aa9e6],
            [2.4, -2.4, 0x8c6bc4],
        ] as const) {
            k.cyl(0.04, 0.04, 1.6, POLE, x, 2.8, z, g, 5);
            k.box(0.03, 0.4, 0.6, c, x, 3.4, z + 0.32, g);
        }

        // The beacon: the orchestrator's thinking light.
        k.cyl(0.08, 0.08, 0.8, POLE, 0, 10.3, 0, g, 6);
        this.addBeacon(g, 10.8);
        if (this.look.christmas) {
            this.squareLights(g, 2.66, 2.1);
            this.squareLights(g, 2.06, 3.82);
            this.snowCap(g, 5.3, 0.12, 2.12);
            this.snowCap(g, 4.1, 0.12, 3.86);
        }
    }

    private addBeacon(g: THREE.Group, y: number) {
        const k = this.kit;
        const c = this.look.theme.beacon;
        const core = k.sph(0.48, this.mats.glow(c, 2.6), 0, y, 0, g, 14);
        core.castShadow = false;
        const halo = glowSprite(hex(c), 6, 0.8);
        halo.position.set(0, y, 0);
        g.add(halo);
        const light = new THREE.PointLight(c, 12, 16);
        light.position.set(0, y, 0);
        g.add(light);
        this.beacon = { core, halo, light };
    }

    /** The lair's HQ: a steel lab tower with glowing tanks and a big dish. */
    private labTower() {
        const k = this.kit;
        const g = k.group(0, 0.14, 0);
        g.rotation.y = Math.PI / 4;
        const steel = 0x5a5f6e;
        const light = 0x8e95a1;
        k.cyl(2.5, 2.6, 1.7, steel, 0, 0.85, 0, g, 8);
        // A plain steel plinth with a teal glow line. No hazard stripes: in Foreman those mean "a person is needed".
        k.cyl(2.62, 2.62, 0.28, 0x3e4250, 0, 0.22, 0, g, 8);
        k.cyl(2.64, 2.64, 0.06, this.mats.glow(0x7cf2c0, 0.8), 0, 0.3, 0, g, 8);
        k.cyl(2.7, 2.7, 0.22, 0x3e4250, 0, 1.8, 0, g, 8);
        k.cyl(1.8, 1.9, 1.5, light, 0, 2.65, 0, g, 12);
        k.cyl(1.83, 1.83, 0.32, this.mats.glow(0x7cf2c0, 0.9), 0, 2.75, 0, g, 12);
        k.cyl(1.95, 1.95, 0.2, 0x3e4250, 0, 3.45, 0, g, 12);
        k.cyl(0.6, 0.85, 4.0, 0x9aa1ad, 0, 5.5, 0, g, 10);
        for (const y of [4.4, 5.6, 6.8]) k.cyl(0.9 - (y - 4.4) * 0.08, 0.9 - (y - 4.4) * 0.08, 0.14, 0x3e4250, 0, y, 0, g, 10);
        const dish = k.mesh(
            new THREE.SphereGeometry(1.2, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2.6),
            this.mats.get(0xf1f3f7, { side: THREE.DoubleSide }),
            0,
            8.2,
            0.3,
            g,
        );
        dish.rotation.x = Math.PI * 0.78;
        k.cyl(0.04, 0.04, 1.2, POLE, 0, 8.4, 0.45, g, 5).rotation.x = -0.6;
        k.cyl(0.07, 0.07, 1.8, POLE, 0, 9.6, 0, g, 6);
        // Doors on the four spoke faces, with yellow frames.
        for (let f = 0; f < 4; f++) {
            const face = k.group(0, 0, 0, g);
            face.rotation.y = (f * Math.PI) / 2;
            k.box(1.1, 1.3, 0.08, 0xf2c14e, 0, 0.75, 2.45, face);
            k.box(0.85, 1.1, 0.1, 0x2b2a3a, 0, 0.7, 2.48, face);
        }
        // Bubbling tanks.
        for (const [x, z] of [
            [1.3, 1.3],
            [-1.3, -1.3],
        ]) {
            k.cyl(0.42, 0.42, 1.3, this.mats.get(0xcfe7f5, { transparent: true, opacity: 0.35 }), x, 2.55, z, g, 12).castShadow = false;
            k.cyl(0.38, 0.38, 0.9, this.mats.glow(0x7cf2c0, 0.8), x, 2.4, z, g, 12);
            k.cyl(0.45, 0.45, 0.1, 0x3e4250, x, 3.25, z, g, 12);
        }
        this.addBeacon(g, 10.6);
        if (this.look.christmas) {
            this.circleLights(g, 2.72, 1.98, 28);
            this.circleLights(g, 1.97, 3.6, 20);
            this.circleLights(g, 0.95, 7.0, 10);
        }
    }

    // --- Christmas -------------------------------------------------------------

    /** Two banks of coloured bulb materials that twinkle in turn. */
    private bulb(i: number): THREE.MeshStandardMaterial {
        const colors = [0xff4d4d, 0xffd54a, 0x4de08a, 0x5ab8ff];
        const bank = this.twinkle[i % 2]!;
        const c = colors[i % colors.length];
        let m = bank.find((x) => x.color.getHex() === c);
        if (!m) {
            m = new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 1.5, flatShading: true });
            bank.push(m);
        }
        return m;
    }

    private squareLights(g: THREE.Group, half: number, y: number) {
        let i = 0;
        for (let side = 0; side < 4; side++) {
            for (let t = -half; t < half; t += 0.42) {
                const [x, z] = side === 0 ? [t, half] : side === 1 ? [half, -t] : side === 2 ? [-t, -half] : [-half, t];
                this.kit.sph(0.07, this.bulb(i++), x, y, z, g, 6).castShadow = false;
            }
        }
    }

    private circleLights(g: THREE.Group, r: number, y: number, n: number) {
        for (let i = 0; i < n; i++) {
            const a = (i / n) * Math.PI * 2;
            this.kit.sph(0.07, this.bulb(i), Math.cos(a) * r, y, Math.sin(a) * r, g, 6).castShadow = false;
        }
    }

    /** A thin layer of snow on a square roof slab. */
    private snowCap(g: THREE.Group, size: number, h: number, y: number) {
        this.kit.box(size + 0.06, h, size + 0.06, 0xffffff, 0, y + h / 2, 0, g);
    }

    /** The Christmas tree, on the green between the plaza and the ring road, with a star and gifts. */
    private christmasTree() {
        const k = this.kit;
        const [x, z] = polar(90, (PLAZA_R + RING_R) / 2);
        this.block(x, z, 1.1);
        const g = k.group(x, 0, z);
        k.cyl(0.14, 0.18, 0.5, 0x7a5a42, 0, 0.25, 0, g, 6);
        const tiers: [number, number, number][] = [
            [0.95, 1.4, 1.05],
            [0.75, 1.2, 1.85],
            [0.52, 1.0, 2.55],
        ];
        let i = 0;
        for (const [r, h, y] of tiers) {
            k.cone(r, h, 0x2f7d46, 0, y, 0, g, 9);
            k.cone(r * 0.55, h * 0.25, 0xffffff, 0, y + h * 0.38, 0, g, 9);
            for (let b = 0; b < 9; b++) {
                const a = (b / 9) * Math.PI * 2 + y;
                const rr = r * 0.78;
                k.sph(0.075, this.bulb(i++), Math.cos(a) * rr, y - h * 0.3, Math.sin(a) * rr, g, 6).castShadow = false;
            }
        }
        const star = new THREE.Shape();
        for (let p = 0; p < 10; p++) {
            const a = (p / 10) * Math.PI * 2 + Math.PI / 2;
            const rr = p % 2 ? 0.13 : 0.3;
            if (p === 0) star.moveTo(Math.cos(a) * rr, Math.sin(a) * rr);
            else star.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
        }
        star.closePath();
        const starMesh = k.mesh(new THREE.ExtrudeGeometry(star, { depth: 0.08, bevelEnabled: false }), this.mats.glow(0xffd54a, 2.2), 0, 3.3, 0, g);
        starMesh.rotation.y = Math.PI / 4;
        const glow = glowSprite("rgba(255,215,90,1)", 1.8, 0.8);
        glow.position.set(0, 3.42, 0);
        g.add(glow);
        for (const [gx, gz, w, c, ribbon] of [
            [0.7, 0.45, 0.42, 0xe2533f, 0xf2c14e],
            [-0.6, 0.6, 0.34, 0x3d7ab8, 0xffffff],
            [0.15, 0.85, 0.3, 0x4fb07a, 0xe2533f],
        ] as const) {
            k.box(w, w * 0.8, w, c, gx, (w * 0.8) / 2, gz, g);
            k.box(w + 0.02, w * 0.8 + 0.02, 0.07, ribbon, gx, (w * 0.8) / 2, gz, g);
            k.box(0.07, w * 0.8 + 0.02, w + 0.02, ribbon, gx, (w * 0.8) / 2, gz, g);
        }
    }

    private snowman(x: number, z: number) {
        const k = this.kit;
        const g = k.group(x, 0, z);
        g.rotation.y = Math.atan2(x, z);
        k.sph(0.38, 0xffffff, 0, 0.32, 0, g, 10);
        k.sph(0.27, 0xffffff, 0, 0.82, 0, g, 10);
        k.sph(0.19, 0xffffff, 0, 1.18, 0, g, 10);
        k.cone(0.05, 0.25, 0xf08a3c, 0, 1.18, 0.28, g, 6).rotation.x = Math.PI / 2;
        for (const s of [-1, 1]) k.sph(0.03, INK, s * 0.07, 1.24, 0.17, g, 5);
        k.cyl(0.13, 0.13, 0.2, INK, 0, 1.43, 0, g, 10);
        k.cyl(0.2, 0.2, 0.03, INK, 0, 1.34, 0, g, 10);
        k.box(0.5, 0.08, 0.08, 0xe2533f, 0, 1.02, 0.05, g);
    }

    // --- the lair's backdrop -----------------------------------------------------

    /** A smoking volcano on its own floating rock behind the island. */
    private volcano() {
        const k = this.kit;
        // Off to the right of the default view, far enough out that it never touches the island.
        const [x, z] = polar(292, ISLAND_R + 7.5);
        const g = k.group(x, -7, z);
        g.scale.setScalar(0.85);
        const gr = this.ground;
        k.mesh(new THREE.CylinderGeometry(6.5, 6.5, 0.8, 24), gr.grass, 0, 0, 0, g);
        const under = k.mesh(new THREE.ConeGeometry(6.4, 8, 14), gr.rock, 0, -4.4, 0, g);
        under.rotation.x = Math.PI;
        const cone = new THREE.CylinderGeometry(1.6, 5.6, 7, 16, 3).toNonIndexed();
        const p = cone.getAttribute("position");
        const jitter = new Map<string, [number, number]>();
        for (let i = 0; i < p.count; i++) {
            const key = `${p.getX(i).toFixed(2)},${p.getY(i).toFixed(2)},${p.getZ(i).toFixed(2)}`;
            if (!jitter.has(key)) jitter.set(key, p.getY(i) > 3.4 || p.getY(i) < -3.4 ? [0, 0] : [range(this.rng, -0.5, 0.5), range(this.rng, -0.5, 0.5)]);
            const [dx, dz] = jitter.get(key)!;
            p.setXYZ(i, p.getX(i) + dx, p.getY(i), p.getZ(i) + dz);
        }
        cone.computeVertexNormals();
        k.mesh(cone, 0x4b4552, 0, 3.9, 0, g);
        if (this.look.christmas) k.mesh(new THREE.CylinderGeometry(1.75, 2.9, 1.6, 16), 0xffffff, 0, 6.65, 0, g);
        const lavaMat = this.mats.get(0xff6a1a, { emissive: 0xff6a1a, emissiveIntensity: 1.8 });
        this.lava.push(lavaMat);
        k.cyl(1.45, 1.45, 0.2, lavaMat, 0, 7.42, 0, g, 16).castShadow = false;
        for (const a of [0.3, 2.2, 4.1]) {
            const streak = k.box(0.3, 3.6, 0.12, lavaMat, Math.cos(a) * 2.7, 5.5, Math.sin(a) * 2.7, g);
            streak.rotation.y = -a + Math.PI / 2;
            streak.rotation.z = 0.5;
            streak.castShadow = false;
        }
        const glow = glowSprite("rgba(255,120,40,1)", 8, 0.7);
        glow.position.set(0, 8, 0);
        g.add(glow);
        for (let i = 0; i < 6; i++) {
            const puff = k.sph(0.9 + i * 0.35, this.mats.get(0x6f6a78, { transparent: true, opacity: 0.75 - i * 0.1 }), i * 0.4, 8.6 + i * 1.3, -i * 0.3, g, 8);
            puff.castShadow = false;
        }
    }

    private palm(x: number, z: number, s: number) {
        const k = this.kit;
        const g = k.group(x, 0, z);
        g.scale.setScalar(s);
        g.rotation.y = this.rng() * Math.PI * 2;
        let px = 0;
        let py = 0;
        for (let i = 0; i < 5; i++) {
            const seg = k.cyl(0.12 - i * 0.01, 0.14 - i * 0.01, 0.5, 0x9c7b5a, px, py + 0.25, 0, g, 6);
            seg.rotation.z = -0.08 * i;
            px += 0.04 * i;
            py += 0.48;
        }
        const top = k.group(px, py, 0, g);
        for (let f = 0; f < 7; f++) {
            const frond = k.group(0, 0, 0, top);
            frond.rotation.y = (f / 7) * Math.PI * 2;
            const leaf = k.box(0.22, 0.04, 1.1, f % 2 ? 0x3f9a4a : 0x4fae5a, 0, -0.15, 0.5, frond);
            leaf.rotation.x = 0.45;
        }
        for (let c = 0; c < 3; c++) k.sph(0.08, 0x6b4a30, Math.cos(c * 2) * 0.12, -0.08, Math.sin(c * 2) * 0.12, top, 6);
    }

    private crystal(x: number, z: number) {
        const k = this.kit;
        const g = k.group(x, 0, z);
        k.mesh(new THREE.DodecahedronGeometry(0.45, 0), 0x6b6676, 0, 0.25, 0, g);
        for (let i = 0; i < 3; i++) {
            const c = k.mesh(new THREE.OctahedronGeometry(0.22, 0), this.mats.glow(i % 2 ? 0xb57cf2 : 0x7cf2c0, 0.6), (i - 1) * 0.22, 0.55 + i * 0.05, 0.1, g);
            c.scale.set(0.7, 1.9, 0.7);
            c.rotation.z = (i - 1) * 0.3;
        }
    }

    private questBoard(): THREE.Vector3 {
        const k = this.kit;
        const [x, z] = polar(QUEST_BOARD.angle, QUEST_BOARD.radius);
        const g = k.group(x, 0.14, z);
        g.rotation.y = Math.atan2(-x, -z);
        for (const s of [-1, 1]) k.cyl(0.07, 0.07, 2.0, 0x8a6a4a, s * 1.0, 1.0, 0, g, 6);
        k.box(2.2, 1.3, 0.1, 0xb8895a, 0, 1.3, 0, g);
        k.box(2.4, 0.12, 0.25, DARK_WOOD, 0, 2.0, 0, g);
        this.notes = k.group(0, 0, 0, g);
        return new THREE.Vector3(x, 2.6, z);
    }

    private reserveLots() {
        for (let i = 0; i < LOT_COUNT; i++) {
            const [x, z] = polar(lotAngle(i), LOT_R);
            this.block(x, z, 3.3);
            const [ox, oz] = polar(lotAngle(i), LOT_R + 2.2);
            this.block(ox, oz, 1.2);
        }
    }

    private reserveSites() {
        for (let slot = 0; slot < SITE_COUNT; slot++) {
            const [x, z] = polar(siteAngle(slot), SITE_R);
            this.block(x, z, 2.9);
        }
    }

    /** Raise a service's building (once) at its slot, with its road. */
    ensureSite(service: ServiceDef, place: SitePlace, instant = false): void {
        if (this.sites.has(service.id)) return;
        const style = service.style ?? "portal";
        const g = this.kit.group(place.x, 0, place.z);
        g.rotation.y = Math.atan2(-place.x, -place.z);
        g.scale.set(0.6, 0.01, 0.6);
        const c = service.color;
        const builders: Record<SiteStyle, () => void> = {
            library: () => this.library(g),
            mine: () => this.mine(g),
            forge: () => this.forge(g),
            proving: () => this.proving(g),
            harbor: () => this.harbor(g, place.x, place.z),
            warehouse: () => this.warehouse(g),
            "ticket-office": () => this.ticketOffice(g, c),
            academy: () => this.academy(g, c),
            "power-station": () => this.powerStation(g, c),
            "message-tower": () => this.messageTower(g, c),
            "post-office": () => this.postOffice(g, c),
            portal: () => this.portal(g, c),
        };
        builders[style]();
        for (const seg of this.graph.segments) if (seg.slot === place.slot) this.drawSegment(seg);
        if (instant) g.scale.set(1, 1, 1);
        this.sites.set(service.id, { service, group: g, labelAt: new THREE.Vector3(place.x, LABEL_Y[style], place.z), rise: instant ? 1 : 0 });
    }

    private library(g: THREE.Group) {
        const k = this.kit;
        k.box(3.4, 0.3, 2.6, 0xdcd3c2, 0, 0.15, 0, g);
        k.box(2.8, 2.0, 1.8, 0xf2ece0, 0, 1.3, -0.3, g);
        for (const o of [-1.2, -0.4, 0.4, 1.2]) k.cyl(0.14, 0.16, 2.0, 0xfaf6ee, o, 1.3, 0.9, g, 8);
        k.box(3.2, 0.25, 2.4, 0xe4ddce, 0, 2.42, 0, g);
        k.gable(3.0, 2.2, 0.8, 2.55, 0x6d8fb3, g);
        k.box(0.7, 1.1, 0.05, 0x5a3a26, 0, 0.85, 0.62, g);
        k.windows(2.6, 1.8, 1.5, 3, 0x3d5a80, g, -1);
        const shelf = k.group(1.9, 0, 1.1, g);
        shelf.rotation.y = -0.5;
        k.box(0.35, 1.2, 1.1, WOOD, 0, 0.6, 0, shelf);
        const books = [0xc2453c, 0x3d7ab8, 0x4f9a5a, 0xe0b23c];
        for (let row = 0; row < 3; row++)
            for (let i = 0; i < 6; i++) k.box(0.25, 0.28, 0.12, books[(i + row) % 4]!, 0.18, 0.25 + row * 0.36, -0.42 + i * 0.16, shelf);
    }

    private mine(g: THREE.Group) {
        const k = this.kit;
        const hill = k.mesh(new THREE.DodecahedronGeometry(2.0, 1), 0x9a958e, 0, 0.6, -0.6, g);
        hill.scale.set(1.2, 0.85, 1);
        k.mesh(new THREE.DodecahedronGeometry(1.0, 0), 0x8a857e, 1.4, 0.4, -0.1, g);
        k.box(1.2, 1.3, 0.3, 0x1c1a22, 0, 0.75, 1.0, g);
        k.box(1.5, 0.18, 0.4, 0x8a6a4a, 0, 1.45, 1.05, g);
        for (const s of [-1, 1]) k.box(0.16, 1.4, 0.35, 0x8a6a4a, s * 0.68, 0.7, 1.05, g);
        for (const s of [-1, 1]) {
            k.cyl(0.04, 0.04, 1.4, DARK_WOOD, s * 1.0, 0.7, 1.4, g, 5);
            k.sph(0.12, this.mats.glow(0xffd36b, 2), s * 1.0, 1.45, 1.4, g, 8).castShadow = false;
            const glow = glowSprite("rgba(255,210,110,1)", 1.3, 0.7);
            glow.position.set(s * 1.0, 1.45, 1.4);
            g.add(glow);
        }
        for (const s of [-1, 1]) k.box(0.05, 0.05, 1.4, POLE, s * 0.3, 0.05, 1.9, g);
        k.box(0.8, 0.5, 0.9, 0x7a5a42, 0.9, 0.3, 1.9, g);
        for (let i = 0; i < 4; i++)
            k.mesh(
                new THREE.DodecahedronGeometry(0.16, 0),
                i % 2 ? this.mats.glow(0x7fe3ff, 1.2) : 0x9aa3ad,
                0.9 + (i % 2) * 0.2 - 0.1,
                0.62,
                1.8 + (i > 1 ? 0.2 : 0),
                g,
            );
    }

    private forge(g: THREE.Group) {
        const k = this.kit;
        k.box(2.8, 1.8, 2.2, 0xb5523b, 0, 0.9, -0.2, g);
        for (let row = 0; row < 4; row++)
            for (let i = 0; i < 6; i++) k.box(0.4, 0.04, 0.04, 0x8f3f2e, -1.1 + i * 0.44 + (row % 2) * 0.2, 0.3 + row * 0.42, 0.92, g);
        k.box(3.0, 0.25, 2.4, 0x5b5560, 0, 1.92, -0.2, g);
        k.cyl(0.35, 0.45, 3.4, 0x6b6670, 0.8, 3.4, -0.6, g, 10);
        for (let i = 0; i < 4; i++) {
            const puff = k.sph(
                0.32 + i * 0.12,
                this.mats.get(0xdedede, { transparent: true, opacity: 0.8 - i * 0.15 }),
                0.8 + i * 0.25,
                5.4 + i * 0.55,
                -0.6 - i * 0.15,
                g,
                8,
            );
            puff.castShadow = false;
        }
        k.box(1.0, 0.9, 0.05, this.mats.glow(0xff7a2a, 2.2), -0.4, 0.6, 0.92, g);
        const fire = glowSprite("rgba(255,130,40,1)", 3, 0.7);
        fire.position.set(-0.4, 0.7, 1.4);
        g.add(fire);
        k.box(0.6, 0.25, 0.3, 0x3e3d47, 1.0, 0.75, 1.5, g);
        k.box(0.3, 0.5, 0.25, 0x3e3d47, 1.0, 0.35, 1.5, g);
    }

    private proving(g: THREE.Group) {
        const k = this.kit;
        k.cyl(2.2, 2.2, 0.12, 0xe8d9b4, 0, 0.06, 0, g, 24).castShadow = false;
        // target dummy
        k.cyl(0.08, 0.08, 1.4, DARK_WOOD, 0, 0.7, -0.8, g, 6);
        for (const [r, c] of [
            [0.6, 0xffffff],
            [0.45, 0xe2533f],
            [0.3, 0xffffff],
            [0.15, 0xe2533f],
        ] as const) {
            const d = k.cyl(r, r, 0.06, c, 0, 1.4, -0.75 + (0.6 - r) * 0.1, g, 20);
            d.rotation.x = Math.PI / 2;
        }
        // pass/fail flag poles
        for (const [x, c] of [
            [-1.5, 0x4fb07a],
            [1.5, 0xe2533f],
        ] as const) {
            k.cyl(0.04, 0.04, 2.0, POLE, x, 1.0, -0.2, g, 5);
            k.box(0.03, 0.45, 0.7, c, x, 1.75, 0.15, g);
        }
        k.box(1.6, 0.35, 0.5, WOOD, 0, 0.2, 1.4, g);
    }

    private harbor(g: THREE.Group, x: number, z: number) {
        const k = this.kit;
        k.box(2.8, 0.2, 2.6, 0xb08458, 0, 0.12, 0, g);
        for (let i = 0; i < 5; i++) k.box(2.8, 0.04, 0.05, 0x8a6a4a, 0, 0.23, -1.2 + i * 0.55, g);
        // The pier runs away from the centre, off the island's edge.
        k.box(1.0, 0.18, 4.2, 0xb08458, 0, 0.1, -3.4, g);
        for (const s of [-1, 1]) k.cyl(0.1, 0.1, 1.2, DARK_WOOD, s * 0.45, 0.6, -5.3, g, 6);
        const b = k.group(0, 0, -6.2, g);
        this.balloons.push(b);
        const env = k.sph(1.2, 0xf2c14e, 0, 3.4, 0, b, 14);
        env.scale.set(1, 1.15, 1);
        for (let i = 0; i < 6; i++) {
            const stripe = k.mesh(new THREE.SphereGeometry(1.215, 14, 10, (i * Math.PI) / 3, Math.PI / 12), 0xe2533f, 0, 3.4, 0, b);
            stripe.scale.set(1, 1.15, 1);
        }
        k.box(0.7, 0.5, 0.7, WOOD, 0, 1.4, 0, b);
        for (const [sx, sz] of [
            [-0.3, -0.3],
            [0.3, -0.3],
            [-0.3, 0.3],
            [0.3, 0.3],
        ])
            k.cyl(0.015, 0.015, 1.3, DARK_WOOD, sx, 2.05, sz, b, 4);
        const far = polar(Math.atan2(z, x) * (180 / Math.PI) + 25, ISLAND_R + 12);
        const b2 = k.group(far[0], 5, far[1]);
        k.sph(0.8, 0x7ec4cf, 0, 1.6, 0, b2, 12).scale.set(1, 1.15, 1);
        k.box(0.45, 0.35, 0.45, WOOD, 0, 0.3, 0, b2);
    }

    /** Any other MCP server: a portal in the service's colour, with a signpost. */
    private portal(g: THREE.Group, c: number) {
        const k = this.kit;
        k.cyl(1.9, 2.0, 0.2, 0xcfc6b6, 0, 0.1, 0, g, 20);
        const a = k.group(0, 0, 0, g);
        a.scale.setScalar(1.7);
        k.mesh(new THREE.TorusGeometry(0.55, 0.12, 8, 18, Math.PI), 0xe9e3f5, 0, 1.4, 0, a);
        for (const s of [-1, 1]) k.cyl(0.12, 0.12, 1.2, 0xe9e3f5, s * 0.55, 0.8, 0, a, 8);
        const swirl = k.mesh(
            new THREE.CircleGeometry(0.5, 24),
            this.mats.get(c, { emissive: c, emissiveIntensity: 1.6, side: THREE.DoubleSide }),
            0,
            1.15,
            0,
            a,
        );
        swirl.castShadow = false;
        this.swirls.push(swirl);
        const glow = glowSprite(hex(c), 3.4, 0.55);
        glow.position.set(0, 2.0, 0.3);
        g.add(glow);
        k.cyl(0.05, 0.05, 1.3, POLE, 1.6, 0.65, 0.9, g, 5);
        k.box(0.9, 0.45, 0.06, c, 1.6, 1.3, 0.9, g);
    }

    /** Jira: a ticket office with a counter window, a queue rope and a big ticket on the roof. */
    private ticketOffice(g: THREE.Group, c: number) {
        const k = this.kit;
        const wall = 0xeef2f8;
        k.box(3.4, 0.2, 2.8, 0xdcd3c2, 0, 0.1, 0, g);
        k.box(3.0, 2.1, 2.0, wall, 0, 1.25, -0.3, g);
        k.box(3.3, 0.28, 2.3, c, 0, 2.42, -0.3, g);
        k.box(1.3, 0.7, 0.05, this.mats.glow(0xfff3c8, 0.7), -0.5, 1.45, 0.72, g);
        k.box(1.5, 0.08, 0.35, WOOD, -0.5, 1.05, 0.85, g);
        k.box(0.7, 1.2, 0.05, DARK_WOOD, 0.9, 0.8, 0.72, g);
        k.windows(2.6, 2.0, 1.5, 3, 0x3d5a80, k.group(0, 0, -0.3, g), -1);
        for (let i = 0; i < 6; i++) k.box(0.3, 0.06, 0.5, i % 2 ? 0xffffff : c, -1.25 + i * 0.3, 1.95, 0.95, g).rotation.x = 0.35;
        const sign = k.group(0, 3.25, -0.3, g);
        k.box(2.0, 0.9, 0.14, c, 0, 0, 0, sign);
        for (const s of [-1, 1]) k.cyl(0.2, 0.2, 0.16, wall, s * 1.0, 0, 0, sign, 12).rotation.x = Math.PI / 2;
        for (let i = 0; i < 4; i++) k.box(0.05, 0.12, 0.16, 0xffffff, 0.45, -0.3 + i * 0.2, 0, sign);
        k.box(0.7, 0.1, 0.16, 0xffffff, -0.25, 0.15, 0, sign);
        k.box(0.5, 0.1, 0.16, 0xffffff, -0.35, -0.12, 0, sign);
        for (const s of [-1, 1]) k.cyl(0.05, 0.05, 0.5, POLE, s * 0.7, -0.6, 0, sign, 5);
        for (const x of [-1.6, -0.9, -0.2]) {
            k.cyl(0.05, 0.06, 0.7, 0xc8a23c, x, 0.45, 1.5, g, 6);
            k.sph(0.07, 0xc8a23c, x, 0.82, 1.5, g, 6);
        }
        k.box(1.4, 0.04, 0.04, 0xc2453c, -0.9, 0.7, 1.5, g);
    }

    /** Microsoft Learn: an academy with columns and a dome wearing a mortarboard. */
    private academy(g: THREE.Group, c: number) {
        const k = this.kit;
        k.box(3.6, 0.25, 2.8, 0xdcd3c2, 0, 0.12, 0, g);
        k.box(3.3, 0.15, 2.5, 0xe8e1d2, 0, 0.32, 0, g);
        k.box(3.0, 2.0, 1.7, 0xf6f2ea, 0, 1.35, -0.35, g);
        for (const o of [-1.2, -0.4, 0.4, 1.2]) k.cyl(0.13, 0.15, 1.9, 0xffffff, o, 1.35, 0.75, g, 8);
        k.box(3.2, 0.22, 2.2, 0xece6d8, 0, 2.42, 0, g);
        k.gable(3.0, 2.0, 0.7, 2.53, c, g);
        k.mesh(new THREE.SphereGeometry(0.85, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2), c, 0, 2.7, -0.75, g);
        const cap = k.box(1.05, 0.07, 1.05, INK, 0, 3.62, -0.75, g);
        cap.rotation.y = Math.PI / 4;
        k.box(0.42, 0.18, 0.42, INK, 0, 3.5, -0.75, g);
        k.cyl(0.02, 0.02, 0.45, 0xf2c14e, 0.5, 3.4, -0.75, g, 4);
        k.box(0.7, 1.1, 0.05, DARK_WOOD, 0, 0.95, 0.52, g);
        k.windows(2.6, 1.7, 1.6, 3, 0x3d5a80, k.group(0, 0, -0.35, g), -1);
        const shelf = k.group(1.75, 0, 1.2, g);
        k.box(0.3, 0.9, 0.8, WOOD, 0, 0.45, 0, shelf);
        const books = [0xc2453c, 0x3d7ab8, 0x4f9a5a, 0xe0b23c];
        for (let row = 0; row < 2; row++)
            for (let i = 0; i < 4; i++) k.box(0.22, 0.26, 0.13, books[(i + row) % 4]!, 0.12, 0.25 + row * 0.36, -0.28 + i * 0.18, shelf);
    }

    /** Power Platform: a control house, a cooling tower, a lightning bolt, and the DLP shield out front. */
    private powerStation(g: THREE.Group, c: number) {
        const k = this.kit;
        k.box(3.8, 0.2, 2.8, 0xcfc6b6, 0, 0.1, 0, g);
        k.box(2.0, 1.6, 1.7, 0xe9e4f2, -0.8, 1.0, 0.1, g);
        k.box(2.2, 0.2, 1.9, c, -0.8, 1.9, 0.1, g);
        k.box(1.2, 0.45, 0.05, this.mats.glow(0xbfe8ff, 0.6), -0.8, 1.2, 0.97, g);
        const profile = [
            [1.05, 0],
            [0.85, 0.8],
            [0.66, 1.7],
            [0.7, 2.4],
            [0.82, 2.9],
        ].map(([r, y]) => new THREE.Vector2(r, y));
        k.mesh(new THREE.LatheGeometry(profile, 18), this.mats.get(0xdedbe6, { side: THREE.DoubleSide }), 1.0, 0.2, -0.4, g);
        for (let i = 0; i < 3; i++) {
            const p = k.sph(
                0.45 + i * 0.15,
                this.mats.get(0xffffff, { transparent: true, opacity: 0.8 - i * 0.2 }),
                1.0 + i * 0.15,
                3.4 + i * 0.5,
                -0.4 - i * 0.1,
                g,
                8,
            );
            p.castShadow = false;
        }
        const bolt = new THREE.Shape();
        bolt.moveTo(0.12, 0.55);
        bolt.lineTo(-0.22, 0);
        bolt.lineTo(0.0, 0);
        bolt.lineTo(-0.12, -0.55);
        bolt.lineTo(0.24, 0.08);
        bolt.lineTo(0.02, 0.08);
        bolt.closePath();
        k.mesh(new THREE.ExtrudeGeometry(bolt, { depth: 0.1, bevelEnabled: false }), this.mats.glow(0xf2c14e, 1.2), -0.8, 2.6, 0.1, g);
        const shield = new THREE.Shape();
        shield.moveTo(0, 0.45);
        shield.quadraticCurveTo(0.25, 0.4, 0.38, 0.32);
        shield.lineTo(0.34, -0.05);
        shield.quadraticCurveTo(0.25, -0.35, 0, -0.5);
        shield.quadraticCurveTo(-0.25, -0.35, -0.34, -0.05);
        shield.lineTo(-0.38, 0.32);
        shield.quadraticCurveTo(-0.25, 0.4, 0, 0.45);
        k.cyl(0.05, 0.05, 1.4, POLE, -1.9, 0.7, 1.1, g, 5);
        k.mesh(new THREE.ExtrudeGeometry(shield, { depth: 0.1, bevelEnabled: false }), c, -1.9, 1.75, 1.1, g);
        k.sph(0.1, 0xffffff, -1.9, 1.75, 1.22, g, 8);
        k.cyl(0.06, 0.07, 2.4, DARK_WOOD, 1.9, 1.2, 1.0, g, 6);
        k.box(0.8, 0.08, 0.08, DARK_WOOD, 1.9, 2.2, 1.0, g);
    }

    /** Teams: a message tower with a radio mast, a blinking light, a speech-bubble sign and a mailbox. */
    private messageTower(g: THREE.Group, c: number) {
        const k = this.kit;
        k.box(3.0, 0.2, 2.6, 0xdcd3c2, 0, 0.1, 0, g);
        k.box(2.4, 1.8, 1.8, 0xeceafb, -0.2, 1.1, 0, g);
        k.box(2.6, 0.22, 2.0, c, -0.2, 2.1, 0, g);
        const front = k.group(-0.2, 0, 0, g);
        k.box(0.7, 1.1, 0.05, DARK_WOOD, 0.6, 0.75, 0.92, front);
        k.box(0.9, 0.5, 0.05, this.mats.glow(0xdfe0ff, 0.5), -0.5, 1.3, 0.92, front);
        k.cyl(0.07, 0.12, 3.4, POLE, 0.6, 3.9, -0.4, g, 6);
        for (const y of [2.8, 3.6, 4.4]) k.box(0.7 - (y - 2.8) * 0.25, 0.05, 0.05, POLE, 0.6, y, -0.4, g);
        const light = k.sph(0.13, this.mats.glow(0xff5a5a, 2.4), 0.6, 5.65, -0.4, g, 8);
        light.castShadow = false;
        this.blinkers.push(light);
        const bubble = k.group(-0.7, 2.9, 0.35, g);
        k.box(1.3, 0.75, 0.16, c, 0, 0, 0, bubble);
        k.cone(0.16, 0.3, c, -0.35, -0.5, 0, bubble, 4).rotation.z = Math.PI;
        for (const x of [-0.35, 0, 0.35]) k.sph(0.08, 0xffffff, x, 0, 0.09, bubble, 8);
        k.cyl(0.05, 0.05, 0.8, POLE, 1.3, 0.4, 1.0, g, 5);
        k.box(0.4, 0.32, 0.55, c, 1.3, 0.95, 1.0, g);
    }

    /** Mail: a brick post office with an envelope sign and a pillar box. */
    private postOffice(g: THREE.Group, c: number) {
        const k = this.kit;
        k.box(3.0, 0.2, 2.6, 0xdcd3c2, 0, 0.1, 0, g);
        k.box(2.6, 1.9, 1.9, 0xc96a52, 0, 1.15, -0.2, g);
        k.gable(2.6, 1.9, 1.0, 2.1, 0x5b5560, g);
        k.box(0.8, 1.2, 0.05, DARK_WOOD, 0, 0.8, 0.77, g);
        k.box(1.0, 0.5, 0.06, 0xffffff, 0, 1.75, 0.78, g);
        for (const r of [0.45, -0.45]) k.box(0.6, 0.05, 0.07, c, 0, 1.82, 0.8, g).rotation.z = r;
        k.cyl(0.25, 0.25, 0.9, c, 1.2, 0.55, 1.0, g, 12);
        k.sph(0.25, c, 1.2, 1.0, 1.0, g, 12);
    }

    private warehouse(g: THREE.Group) {
        const k = this.kit;
        k.box(3.0, 2.0, 2.2, 0xc8b79a, 0, 1.0, -0.2, g);
        const roof = k.cyl(1.15, 1.15, 3.1, 0x8a8f99, 0, 2.0, -0.2, g, 10);
        roof.rotation.z = Math.PI / 2;
        roof.scale.set(1, 1, 0.95);
        k.box(1.4, 1.4, 0.05, 0x7a7f88, 0, 0.7, 0.92, g);
        for (let i = 0; i < 5; i++) k.box(1.4, 0.04, 0.06, 0x6a6f78, 0, 0.15 + i * 0.28, 0.95, g);
        for (const [cx, cy, cz] of [
            [1.8, 0.25, 0.9],
            [1.8, 0.75, 0.9],
            [-1.8, 0.25, 0.8],
        ])
            k.box(0.5, 0.5, 0.5, 0xc79a62, cx, cy, cz, g);
    }

    private tree(x: number, z: number, s: number) {
        const k = this.kit;
        const g = k.group(x, 0, z);
        g.scale.setScalar(s);
        k.cyl(0.12, 0.16, 0.8, 0x7a5a42, 0, 0.4, 0, g, 6);
        const kind = this.rng();
        const snowy = this.look.christmas;
        if (kind < 0.55 || snowy) {
            k.cone(0.7, 1.4, snowy ? 0x3f8a55 : 0x4f9a5a, 0, 1.3, 0, g, 7);
            k.cone(0.55, 1.1, snowy ? 0x4c9a62 : 0x5fae66, 0, 1.9, 0, g, 7);
            if (snowy) {
                k.cone(0.36, 0.5, 0xffffff, 0, 2.27, 0, g, 7);
                k.cone(0.5, 0.35, 0xffffff, 0, 1.73, 0, g, 7);
            }
        } else {
            k.mesh(new THREE.IcosahedronGeometry(0.75, 0), kind < 0.82 ? 0x6cbb5f : 0xf0a3b8, 0, 1.35, 0, g);
        }
    }

    private scatter() {
        // Fewer tries than the island's area would allow: a sparser wood keeps the buildings easy to pick out.
        for (let i = 0; i < 520; i++) {
            const [x, z] = polar(range(this.rng, 0, 360), Math.sqrt(range(this.rng, 0.05, 1)) * (ISLAND_R - 0.9));
            if (this.free(x, z, 0.85)) {
                if (this.look.theme.flora === "tropical") {
                    const kind = this.rng();
                    if (kind < 0.62) this.palm(x, z, range(this.rng, 0.8, 1.1));
                    else if (kind < 0.8) this.crystal(x, z);
                    else this.tree(x, z, range(this.rng, 0.7, 0.95));
                } else {
                    this.tree(x, z, range(this.rng, 0.75, 1.15));
                }
                this.block(x, z, 0.85);
            }
        }
        if (this.look.christmas) {
            let made = 0;
            for (let i = 0; i < 200 && made < 5; i++) {
                const [x, z] = polar(range(this.rng, 0, 360), range(this.rng, RING_R + 1.2, ISLAND_R - 1.2));
                if (this.free(x, z, 0.6)) {
                    this.snowman(x, z);
                    this.block(x, z, 0.6);
                    made++;
                }
            }
            return;
        }
        const flowers = [0xffffff, 0xf2c14e, 0xf06aa8, 0xa98be0];
        for (let i = 0; i < 360; i++) {
            const [x, z] = polar(range(this.rng, 0, 360), range(this.rng, PLAZA_R + 0.6, ISLAND_R - 0.5));
            if (this.free(x, z, 0.12)) this.kit.sph(0.09, flowers[i % 4]!, x, 0.1, z, undefined, 6).castShadow = false;
        }
    }

    private clouds() {
        const mat = this.mats.get(0xffffff, { transparent: true, opacity: 0.92 });
        for (const [a, out, y, s] of [
            [200, 9, -5, 1.6],
            [250, 10, -10, 1.8],
            [300, 8, -12, 1.5],
            [150, 11, -9, 1.4],
            [270, 14, 6, 1.2],
            [215, 15, 3, 1.1],
            [60, 12, -14, 1.3],
        ] as [number, number, number, number][]) {
            const [x, z] = polar(a, ISLAND_R + out);
            const g = this.kit.group(x, y, z);
            g.scale.setScalar(s);
            for (let i = 0; i < 6; i++) {
                const c = this.kit.sph(
                    range(this.rng, 0.8, 1.4),
                    mat,
                    range(this.rng, -1.8, 1.8),
                    range(this.rng, -0.3, 0.4),
                    range(this.rng, -0.8, 0.8),
                    g,
                    8,
                );
                c.castShadow = false;
                c.receiveShadow = false;
            }
        }
    }
}
