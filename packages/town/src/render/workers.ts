import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import type { Prop, Worker } from "../director/director.ts";
import { Rx, Ry, Rz, S3, T, chain, painted } from "./kit.ts";
import type { AgentColors } from "./palette.ts";
import type { WorldLook } from "./theme.ts";

/**
 * Hundreds of little workers in a handful of draw calls.
 * Each body part is one InstancedMesh; poses are procedural (bob, squash, leg and arm swing).
 */

const CAPACITY = 640;
const SKIN = 0xf4cfa8;
const PANTS = 0x4a4560;
const SHOE = 0x3a3548;
const EYE = 0x1d1b26;

type CarriedProp = Exclude<Prop, "none">;

/**
 * Body parts, all built on the same rig so every pose works for every style:
 * hips at y 0.32, shoulders at y 0.8, carried props above the head.
 * `body` and `arm` are tinted per agent; the rest keep their painted colours.
 */
function partGeometries(look: WorldLook) {
    const hat = look.christmas;
    const hammer = mergeGeometries([
        painted(new THREE.CylinderGeometry(0.025, 0.025, 0.42, 5), 0x8a6a4a, chain(T(0, -0.4, 0.15), Rx(Math.PI / 2))),
        painted(new THREE.BoxGeometry(0.1, 0.16, 0.1), 0x6b6f78, T(0, -0.4, 0.36)),
    ])!;

    if (look.theme.worker === "bot") {
        // Lair helper bots: a round tinted body, a steel dome with a visor and two glowing eyes, an antenna.
        const head = mergeGeometries([
            painted(new THREE.SphereGeometry(0.25, 14, 10), 0xe6e9ef, T(0, 1.0, 0)),
            painted(new THREE.BoxGeometry(0.38, 0.14, 0.12), 0x1d2b3a, T(0, 1.02, 0.19)),
            painted(new THREE.SphereGeometry(0.045, 8, 6), 0x7cf2ff, T(-0.08, 1.03, 0.25)),
            painted(new THREE.SphereGeometry(0.045, 8, 6), 0x7cf2ff, T(0.08, 1.03, 0.25)),
            ...(hat ? [] : [painted(new THREE.CylinderGeometry(0.015, 0.015, 0.24, 4), 0x8a8f99, chain(T(0.13, 1.3, 0), Rz(-0.4)))]),
        ])!;
        const body = mergeGeometries([
            painted(new THREE.SphereGeometry(0.27, 14, 10), 0xffffff, chain(T(0, 0.6, 0), S3(1, 1.05, 0.9))),
            painted(new THREE.CylinderGeometry(0.2, 0.2, 0.08, 12), 0xc9c9c9, T(0, 0.82, 0)),
            painted(new THREE.BoxGeometry(0.16, 0.1, 0.06), 0xe8e8e8, T(0, 0.62, 0.23)),
            ...(hat ? [] : [painted(new THREE.SphereGeometry(0.06, 8, 6), 0xffffff, T(0.19, 1.41, 0))]),
        ])!;
        const leg = mergeGeometries([
            painted(new THREE.CylinderGeometry(0.07, 0.07, 0.22, 8), 0x8a8f99, T(0, -0.11, 0)),
            painted(new THREE.SphereGeometry(0.1, 8, 6), 0x3e4250, chain(T(0, -0.27, 0.03), S3(1, 0.6, 1.3))),
        ])!;
        const arm = mergeGeometries([
            painted(new THREE.CylinderGeometry(0.045, 0.045, 0.34, 6), 0xd8d8d8, T(0, -0.17, 0)),
            painted(new THREE.SphereGeometry(0.07, 6, 5), 0xffffff, T(0, -0.37, 0)),
        ])!;
        return { head, body, leg, arm, hammer, hatY: 1.17, propY: hat ? 1.66 : 1.5 };
    }

    const head = mergeGeometries([
        painted(new THREE.SphereGeometry(0.22, 12, 8), SKIN, T(0, 0.98, 0)),
        painted(new THREE.SphereGeometry(0.035, 6, 4), EYE, T(-0.08, 1.0, 0.19)),
        painted(new THREE.SphereGeometry(0.035, 6, 4), EYE, T(0.08, 1.0, 0.19)),
    ])!;
    const body = mergeGeometries([
        painted(new THREE.CapsuleGeometry(0.21, 0.22, 3, 8), 0xffffff, chain(T(0, 0.58, 0), S3(1, 0.96, 0.92))),
        ...(hat
            ? []
            : [
                  painted(new THREE.CylinderGeometry(0.245, 0.255, 0.06, 12), 0xd2d2d2, T(0, 1.14, 0)),
                  painted(new THREE.CylinderGeometry(0.15, 0.2, 0.15, 10), 0xffffff, T(0, 1.22, 0)),
              ]),
    ])!;
    const leg = mergeGeometries([
        painted(new THREE.CylinderGeometry(0.065, 0.065, 0.3, 6), PANTS, T(0, -0.15, 0)),
        painted(new THREE.BoxGeometry(0.13, 0.07, 0.19), SHOE, T(0, -0.3, 0.03)),
    ])!;
    const arm = painted(new THREE.CylinderGeometry(0.05, 0.05, 0.4, 6), 0xffffff, T(0, -0.2, 0));
    return { head, body, leg, arm, hammer, hatY: 1.12, propY: hat ? 1.62 : 1.4 };
}

/** A Santa hat with a white brim and pompom, its brim resting at y = 0. */
function santaHat(): THREE.BufferGeometry {
    return mergeGeometries([
        painted(new THREE.CylinderGeometry(0.245, 0.25, 0.08, 12), 0xffffff, T(0, 0.02, 0)),
        painted(new THREE.ConeGeometry(0.22, 0.42, 10), 0xd8312b, chain(T(0, 0.24, -0.03), Rx(-0.35))),
        painted(new THREE.SphereGeometry(0.065, 8, 6), 0xffffff, T(0, 0.44, -0.18)),
    ])!;
}

function propGeometries(christmas: boolean): Record<CarriedProp, { geo: THREE.BufferGeometry; glow?: number; stack?: boolean }> {
    const books = [0xc2453c, 0x3d7ab8, 0x4f9a5a];
    const present = {
        geo: mergeGeometries([
            painted(new THREE.BoxGeometry(0.45, 0.38, 0.45), 0xd8312b, T(0, 0.19, 0)),
            painted(new THREE.BoxGeometry(0.47, 0.4, 0.08), 0xf2c14e, T(0, 0.19, 0)),
            painted(new THREE.BoxGeometry(0.08, 0.4, 0.47), 0xf2c14e, T(0, 0.19, 0)),
            painted(new THREE.TorusGeometry(0.08, 0.03, 5, 10), 0xf2c14e, chain(T(-0.07, 0.44, 0), Ry(0.6))),
            painted(new THREE.TorusGeometry(0.08, 0.03, 5, 10), 0xf2c14e, chain(T(0.07, 0.44, 0), Ry(-0.6))),
        ])!,
        glow: 0x3a1608,
    };
    return {
        book: {
            geo: mergeGeometries(books.map((c, i) => painted(new THREE.BoxGeometry(0.4, 0.09, 0.3), c, chain(T(0, 0.045 + i * 0.1, 0), Ry((i - 1) * 0.15)))))!,
            stack: true,
        },
        lantern: {
            geo: mergeGeometries([
                painted(new THREE.SphereGeometry(0.13, 8, 6), 0xffd36b, T(0, 0.16, 0)),
                painted(new THREE.CylinderGeometry(0.08, 0.1, 0.06, 6), 0x3a3548, T(0, 0.31, 0)),
            ])!,
            glow: 0xffc850,
        },
        ore: {
            geo: mergeGeometries([
                painted(new THREE.DodecahedronGeometry(0.22, 0), 0x9aa3ad, T(0, 0.14, 0)),
                painted(new THREE.OctahedronGeometry(0.09, 0), 0x7fe3ff, T(0.1, 0.27, 0.06)),
            ])!,
        },
        gear: { geo: painted(new THREE.TorusGeometry(0.19, 0.08, 6, 10), 0x8a8f99, T(0, 0.2, 0)) },
        plank: { geo: painted(new THREE.BoxGeometry(0.14, 0.08, 1.3), 0xc9935a, chain(T(0, 0.05, 0), Ry(0.35))) },
        parcel: {
            geo: mergeGeometries([
                painted(new THREE.BoxGeometry(0.4, 0.32, 0.36), 0xc79a62, T(0, 0.16, 0)),
                painted(new THREE.BoxGeometry(0.41, 0.06, 0.37), 0xe9d9b8, T(0, 0.2, 0)),
            ])!,
        },
        envelope: {
            geo: mergeGeometries([
                painted(new THREE.BoxGeometry(0.42, 0.05, 0.3), 0xffffff, T(0, 0.04, 0)),
                painted(new THREE.SphereGeometry(0.06, 6, 4), 0x7b4fd6, T(0, 0.08, 0)),
            ])!,
        },
        scroll: {
            geo: mergeGeometries([
                painted(new THREE.CylinderGeometry(0.08, 0.08, 0.5, 8), 0xf3e6c4, chain(T(0, 0.08, 0), Rz(Math.PI / 2))),
                painted(new THREE.SphereGeometry(0.07, 6, 4), 0xc2453c, T(0, 0.08, 0.08)),
            ])!,
        },
        crate: christmas ? present : { geo: painted(new THREE.BoxGeometry(0.45, 0.4, 0.45), 0xffcf4a, T(0, 0.2, 0)), glow: 0xffb820 },
        note: {
            geo: mergeGeometries([
                painted(new THREE.BoxGeometry(0.36, 0.03, 0.3), 0xfff4c2, T(0, 0.02, 0)),
                painted(new THREE.SphereGeometry(0.04, 6, 4), 0xe2533f, T(0, 0.05, 0)),
            ])!,
            stack: true,
        },
        flag: {
            geo: mergeGeometries([
                painted(new THREE.CylinderGeometry(0.025, 0.025, 0.7, 5), 0x6b6f78, T(0, 0.35, 0)),
                painted(new THREE.BoxGeometry(0.03, 0.25, 0.35), 0x4fb07a, T(0, 0.55, 0.18)),
            ])!,
        },
        box: { geo: painted(new THREE.BoxGeometry(0.38, 0.3, 0.38), 0xb98e5c, T(0, 0.15, 0)), stack: true },
        ticket: {
            geo: mergeGeometries([
                painted(new THREE.BoxGeometry(0.5, 0.05, 0.32), 0x2f6fde, T(0, 0.04, 0)),
                painted(new THREE.BoxGeometry(0.3, 0.02, 0.05), 0xffffff, T(-0.05, 0.075, -0.06)),
                painted(new THREE.BoxGeometry(0.22, 0.02, 0.05), 0xffffff, T(-0.09, 0.075, 0.05)),
                painted(new THREE.BoxGeometry(0.03, 0.02, 0.26), 0xffffff, T(0.15, 0.075, 0)),
            ])!,
            stack: true,
        },
        shield: { geo: painted(shieldGeometry(), 0x8a4fd0, chain(T(0, 0.32, 0), S3(0.6, 0.6, 1))), glow: 0x3a1f66 },
        letter: {
            geo: mergeGeometries([
                painted(new THREE.BoxGeometry(0.44, 0.05, 0.3), 0xffffff, T(0, 0.04, 0)),
                painted(new THREE.BoxGeometry(0.44, 0.02, 0.04), 0xd9daf7, chain(T(0, 0.07, 0), Ry(0.55))),
                painted(new THREE.BoxGeometry(0.44, 0.02, 0.04), 0xd9daf7, chain(T(0, 0.07, 0), Ry(-0.55))),
                painted(new THREE.SphereGeometry(0.06, 6, 4), 0x5b5fc7, T(0, 0.09, 0)),
            ])!,
        },
    };
}

function shieldGeometry(): THREE.BufferGeometry {
    const s = new THREE.Shape();
    s.moveTo(0, 0.45);
    s.quadraticCurveTo(0.25, 0.4, 0.38, 0.32);
    s.lineTo(0.34, -0.05);
    s.quadraticCurveTo(0.25, -0.35, 0, -0.5);
    s.quadraticCurveTo(-0.25, -0.35, -0.34, -0.05);
    s.lineTo(-0.38, 0.32);
    s.quadraticCurveTo(-0.25, 0.4, 0, 0.45);
    const g = new THREE.ExtrudeGeometry(s, { depth: 0.1, bevelEnabled: false, curveSegments: 4 });
    g.translate(0, 0, -0.05);
    return g;
}

function instanced(geo: THREE.BufferGeometry, mat: THREE.Material, count: number, tinted = false): THREE.InstancedMesh {
    const m = new THREE.InstancedMesh(geo, mat, count);
    m.castShadow = true;
    m.receiveShadow = true;
    // Instances roam the whole island; the geometry's own bounds would cull them wrongly.
    m.frustumCulled = false;
    m.count = 0;
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    if (tinted) m.setColorAt(0, new THREE.Color(1, 1, 1));
    return m;
}

export class WorkerLayer {
    readonly group = new THREE.Group();
    private head: THREE.InstancedMesh;
    private body: THREE.InstancedMesh;
    private legs: THREE.InstancedMesh;
    private arms: THREE.InstancedMesh;
    private hammers: THREE.InstancedMesh;
    private hats?: THREE.InstancedMesh;
    private readonly hatY: number;
    private readonly propY: number;
    private props = new Map<CarriedProp, { mesh: THREE.InstancedMesh; stack: boolean; n: number }>();
    private badges = new Map<number, { sprite: THREE.Sprite; text: string }>();
    private badgeTextures = new Map<string, THREE.Texture>();

    // scratch
    private base = new THREE.Matrix4();
    private m = new THREE.Matrix4();
    private q = new THREE.Quaternion();
    private v = new THREE.Vector3();
    private one = new THREE.Vector3(1, 1, 1);
    private yAxis = new THREE.Vector3(0, 1, 0);
    private color = new THREE.Color();

    constructor(
        private readonly scene: THREE.Scene,
        private readonly colors: AgentColors,
        look: WorldLook,
    ) {
        scene.add(this.group);
        const g = partGeometries(look);
        this.hatY = g.hatY;
        this.propY = g.propY;
        const plain = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.85 });
        this.head = instanced(g.head, plain, CAPACITY);
        this.body = instanced(g.body, plain, CAPACITY, true);
        this.legs = instanced(g.leg, plain, CAPACITY * 2);
        this.arms = instanced(g.arm, plain, CAPACITY * 2, true);
        this.hammers = instanced(g.hammer, plain, CAPACITY);
        this.group.add(this.head, this.body, this.legs, this.arms, this.hammers);
        if (look.christmas) {
            this.hats = instanced(santaHat(), plain, CAPACITY);
            this.group.add(this.hats);
        }

        for (const [prop, def] of Object.entries(propGeometries(look.christmas)) as [CarriedProp, ReturnType<typeof propGeometries>[CarriedProp]][]) {
            const mat = def.glow
                ? new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, emissive: def.glow, emissiveIntensity: 0.9 })
                : plain;
            const mesh = instanced(def.geo, mat, CAPACITY);
            this.group.add(mesh);
            this.props.set(prop, { mesh, stack: !!def.stack, n: 0 });
        }
    }

    /** Remove the workers from the scene and free their GPU resources. */
    dispose(): void {
        this.scene.remove(this.group);
        const mats = new Set<THREE.Material>();
        this.group.traverse((o) => {
            if (o instanceof THREE.InstancedMesh) {
                o.geometry.dispose();
                mats.add(o.material as THREE.Material);
                o.dispose();
            } else if (o instanceof THREE.Sprite) {
                o.material.dispose();
            }
        });
        for (const m of mats) m.dispose();
        for (const t of this.badgeTextures.values()) t.dispose();
    }

    update(workers: readonly Worker[], time: number, showBadges = true): void {
        let n = 0;
        let legs = 0;
        let arms = 0;
        let hammers = 0;
        for (const p of this.props.values()) p.n = 0;
        const seen = new Set<number>();

        for (const w of workers) {
            if (n >= CAPACITY) break;
            const pose = this.pose(w, time);

            // Base transform: position (with bob), facing.
            this.q.setFromAxisAngle(this.yAxis, w.face + pose.turn);
            this.v.set(w.x + pose.dx, pose.y, w.z + pose.dz);
            this.base.compose(this.v, this.q, this.one);

            this.head.setMatrixAt(n, this.m.copy(this.base).multiply(pose.squash));
            this.body.setMatrixAt(n, this.m.copy(this.base).multiply(pose.squash));
            this.body.setColorAt(n, this.color.setHex(this.colors.of(w.agentId)));
            this.hats?.setMatrixAt(
                n,
                this.m
                    .copy(this.base)
                    .multiply(pose.squash)
                    .multiply(T(0, this.hatY, 0)),
            );

            for (const s of [-1, 1]) {
                this.legs.setMatrixAt(
                    legs++,
                    this.m
                        .copy(this.base)
                        .multiply(T(0.1 * s, 0.32, 0))
                        .multiply(Rx(pose.legSwing * s)),
                );
                const arm = this.m
                    .copy(this.base)
                    .multiply(pose.squash)
                    .multiply(T(0.26 * s, 0.8, 0))
                    .multiply(Rz(pose.armSplay * s));
                arm.multiply(Rx(s === 1 ? pose.armRight : pose.armLeft));
                this.arms.setMatrixAt(arms, arm);
                this.arms.setColorAt(arms++, this.color);
                if (s === 1 && pose.hammer) this.hammers.setMatrixAt(hammers++, arm);
            }

            if (w.carry !== "none" && w.phase !== "working") {
                const p = this.props.get(w.carry)!;
                const stack = p.stack ? 1 + Math.min(w.count - 1, 8) * 0.22 : 1;
                this.m
                    .copy(this.base)
                    .multiply(pose.squash)
                    .multiply(T(0, this.propY, 0))
                    .multiply(S3(1, stack, 1));
                p.mesh.setMatrixAt(p.n++, this.m);
            }

            if (showBadges && w.count > 1) {
                seen.add(w.id);
                this.badge(w, `×${w.count}`, pose.y);
            }
            n++;
        }

        for (const [id, b] of this.badges) {
            if (!seen.has(id)) {
                this.group.remove(b.sprite);
                b.sprite.material.dispose();
                this.badges.delete(id);
            }
        }

        this.finish(this.head, n);
        this.finish(this.body, n);
        this.finish(this.legs, legs);
        this.finish(this.arms, arms);
        this.finish(this.hammers, hammers);
        if (this.hats) this.finish(this.hats, n);
        for (const p of this.props.values()) this.finish(p.mesh, p.n);
    }

    private finish(mesh: THREE.InstancedMesh, count: number) {
        mesh.count = count;
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }

    /** Procedural pose for a worker this frame. */
    private pose(w: Worker, time: number) {
        const id = w.id;
        const carrying = w.carry !== "none";
        let y = 0;
        let dx = 0;
        let dz = 0;
        let turn = 0;
        let legSwing = 0;
        let armLeft = 0;
        let armRight = 0;
        let armSplay = 0.12;
        let sy = 1;
        let hammer = false;

        if (w.phase === "working") {
            // Spread workers at the same spot in a little cluster instead of a single pile.
            const ang = id * 2.39996;
            const r = w.dest === "scaffold" ? 0.35 : 0.45 + (id % 3) * 0.28;
            dx = Math.cos(ang) * r;
            dz = Math.sin(ang) * r;
            if (w.dest === "scaffold") y = id % 2 ? 0.94 : 0;
            const k = Math.sin(time * 9 + id);
            if (w.pose === "hammer") {
                hammer = true;
                armRight = -2.3 + k * 0.9;
                armLeft = -0.5;
                sy = 1 - Math.max(0, -k) * 0.06;
            } else {
                armLeft = -1.1 + k * 0.5;
                armRight = -1.1 - k * 0.5;
                y += Math.abs(k) * 0.05;
                turn = Math.sin(time * 1.3 + id) * 0.4;
                sy = 1 - Math.abs(k) * 0.05;
            }
        } else {
            const ph = w.stride * 2.6;
            legSwing = Math.sin(ph) * 0.6;
            const bounce = Math.abs(Math.sin(ph));
            y = bounce * 0.07;
            sy = 0.95 + bounce * 0.08;
            if (carrying) {
                armLeft = armRight = Math.PI;
                armSplay = 0.3;
            } else {
                armLeft = -legSwing * 0.9;
                armRight = legSwing * 0.9;
            }
        }

        const squash = S3(1 + (1 - sy) * 0.6, sy, 1 + (1 - sy) * 0.6);
        return { y, dx, dz, turn, legSwing, armLeft, armRight, armSplay, squash, hammer };
    }

    private badge(w: Worker, text: string, y: number) {
        let b = this.badges.get(w.id);
        if (!b || b.text !== text) {
            if (b) {
                this.group.remove(b.sprite);
                b.sprite.material.dispose();
            }
            const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.badgeTexture(text), depthWrite: false, transparent: true }));
            sprite.scale.set(0.95, 0.55, 1);
            sprite.renderOrder = 10;
            this.group.add(sprite);
            b = { sprite, text };
            this.badges.set(w.id, b);
        }
        b.sprite.position.set(w.x, 2.35 + y, w.z);
    }

    private badgeTexture(text: string): THREE.Texture {
        let tex = this.badgeTextures.get(text);
        if (!tex) {
            const c = document.createElement("canvas");
            c.width = 192;
            c.height = 112;
            const g = c.getContext("2d")!;
            g.fillStyle = "#fffdf7";
            g.beginPath();
            g.roundRect(6, 6, 180, 80, 36);
            g.fill();
            g.beginPath();
            g.moveTo(82, 84);
            g.lineTo(96, 106);
            g.lineTo(110, 84);
            g.fill();
            g.fillStyle = "#2b2a3a";
            g.font = "700 54px system-ui, sans-serif";
            g.textAlign = "center";
            g.textBaseline = "middle";
            g.fillText(text, 96, 48);
            tex = new THREE.CanvasTexture(c);
            tex.colorSpace = THREE.SRGBColorSpace;
            this.badgeTextures.set(text, tex);
        }
        return tex;
    }
}
