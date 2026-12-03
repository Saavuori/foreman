import * as THREE from "three";
import type { Fx } from "../director/director.ts";
import { ISLAND_R } from "../world/layout.ts";

/** Pooled particles: puffs (dust, smoke, steam) and confetti, each a single InstancedMesh. */

interface Particle {
    x: number;
    y: number;
    z: number;
    vx: number;
    vy: number;
    vz: number;
    life: number;
    max: number;
    size: number;
    color: number;
    spin: number;
    rx: number;
    ry: number;
    gravity: number;
    drag: number;
}

const PUFF_CAP = 700;
const PLANE_CAP = 40;
const SNOW_COUNT = 1100;
const SNOW_R = ISLAND_R + 9;
const SNOW_TOP = 24;
const CONFETTI_CAP = 900;
const CONFETTI_COLORS = [0xe2533f, 0x5aa9e6, 0xf2c14e, 0x4fb07a, 0x8c6bc4, 0xf06aa8];

export class FxLayer {
    private puffs: Particle[] = [];
    private confetti: Particle[] = [];
    private planes: Particle[] = [];
    private planeMesh: THREE.InstancedMesh;
    private snowMesh: THREE.InstancedMesh;
    private flakes: { x: number; y: number; z: number; v: number; phase: number }[] = [];
    private puffMesh: THREE.InstancedMesh;
    private confettiMesh: THREE.InstancedMesh;
    private m = new THREE.Matrix4();
    private q = new THREE.Quaternion();
    private e = new THREE.Euler();
    private p = new THREE.Vector3();
    private s = new THREE.Vector3();
    private c = new THREE.Color();
    private rng = Math.random;

    constructor(scene: THREE.Scene) {
        this.puffMesh = new THREE.InstancedMesh(
            new THREE.IcosahedronGeometry(1, 0),
            new THREE.MeshStandardMaterial({ flatShading: true, roughness: 1, transparent: true, opacity: 0.85 }),
            PUFF_CAP,
        );
        this.confettiMesh = new THREE.InstancedMesh(
            new THREE.BoxGeometry(0.13, 0.13, 0.025),
            new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.6, side: THREE.DoubleSide }),
            CONFETTI_CAP,
        );
        // A paper plane: a flat three-sided cone pointing along +z.
        const planeGeo = new THREE.ConeGeometry(0.3, 0.8, 3);
        planeGeo.rotateX(Math.PI / 2);
        planeGeo.scale(1, 0.35, 1);
        this.planeMesh = new THREE.InstancedMesh(
            planeGeo,
            new THREE.MeshStandardMaterial({ flatShading: true, color: 0xffffff, side: THREE.DoubleSide }),
            PLANE_CAP,
        );
        for (const mesh of [this.puffMesh, this.confettiMesh, this.planeMesh]) {
            mesh.frustumCulled = false;
            mesh.count = 0;
            mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
            mesh.setColorAt(0, new THREE.Color());
            scene.add(mesh);
        }
        this.confettiMesh.castShadow = true;

        this.snowMesh = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(0.07, 0), new THREE.MeshBasicMaterial({ color: 0xffffff }), SNOW_COUNT);
        this.snowMesh.frustumCulled = false;
        this.snowMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        this.snowMesh.visible = false;
        scene.add(this.snowMesh);
        for (let i = 0; i < SNOW_COUNT; i++) {
            const a = this.rng() * Math.PI * 2;
            const r = Math.sqrt(this.rng()) * SNOW_R;
            this.flakes.push({ x: Math.cos(a) * r, y: this.rng() * SNOW_TOP, z: Math.sin(a) * r, v: 0.9 + this.rng() * 0.9, phase: this.rng() * 6 });
        }
    }

    /** Gentle snowfall over the whole island (Christmas). */
    setSnow(on: boolean): void {
        this.snowMesh.visible = on;
    }

    get active(): number {
        return this.puffs.length + this.confetti.length + this.planes.length;
    }

    spawn(fx: Fx): void {
        const r = this.rng;
        switch (fx.kind) {
            case "confetti":
                for (let i = 0; i < 70; i++) {
                    const a = r() * Math.PI * 2;
                    const sp = 1.5 + r() * 2.5;
                    this.add(this.confetti, CONFETTI_CAP, {
                        x: fx.x,
                        y: 3.2,
                        z: fx.z,
                        vx: Math.cos(a) * sp,
                        vy: 4 + r() * 4,
                        vz: Math.sin(a) * sp,
                        max: 2.2 + r() * 1.2,
                        size: 1,
                        color: CONFETTI_COLORS[i % CONFETTI_COLORS.length]!,
                        spin: 6 + r() * 8,
                        gravity: 7,
                        drag: 1.6,
                    });
                }
                break;
            case "smoke":
                for (let i = 0; i < 14; i++)
                    this.add(this.puffs, PUFF_CAP, {
                        x: fx.x + (r() - 0.5) * 0.8,
                        y: 1 + r() * 1.5,
                        z: fx.z + (r() - 0.5) * 0.8,
                        vx: (r() - 0.5) * 0.4,
                        vy: 0.9 + r() * 0.9,
                        vz: (r() - 0.5) * 0.4,
                        max: 1.8 + r() * 1.4,
                        size: 0.35 + r() * 0.35,
                        color: 0x3b3a45,
                        spin: 0,
                        gravity: 0,
                        drag: 0.3,
                    });
                break;
            case "rise":
            case "pack":
                for (let i = 0; i < 26; i++) {
                    const a = (i / 26) * Math.PI * 2;
                    const rad = 2 + r() * 0.6;
                    this.add(this.puffs, PUFF_CAP, {
                        x: fx.x + Math.cos(a) * rad,
                        y: 0.2,
                        z: fx.z + Math.sin(a) * rad,
                        vx: Math.cos(a) * 1.4,
                        vy: 0.4 + r() * 0.8,
                        vz: Math.sin(a) * 1.4,
                        max: 0.9 + r() * 0.6,
                        size: 0.3 + r() * 0.3,
                        color: 0xf1e6cf,
                        spin: 0,
                        gravity: 0,
                        drag: 2.2,
                    });
                }
                break;
            case "plane": {
                // Off it goes: outward from the island and up into the sky.
                const len = Math.hypot(fx.x, fx.z) || 1;
                this.add(this.planes, PLANE_CAP, {
                    x: fx.x,
                    y: 3.6,
                    z: fx.z,
                    vx: (fx.x / len) * 3.2,
                    vy: 1.1,
                    vz: (fx.z / len) * 3.2,
                    max: 4.5,
                    size: 1,
                    color: 0xffffff,
                    spin: 0,
                    gravity: -0.15,
                    drag: 0,
                });
                break;
            }
            case "dust":
                for (let i = 0; i < 3; i++)
                    this.add(this.puffs, PUFF_CAP, {
                        x: fx.x + (r() - 0.5) * 0.3,
                        y: 0.1,
                        z: fx.z + (r() - 0.5) * 0.3,
                        vx: (r() - 0.5) * 0.3,
                        vy: 0.25 + r() * 0.3,
                        vz: (r() - 0.5) * 0.3,
                        max: 0.5 + r() * 0.3,
                        size: 0.07 + r() * 0.07,
                        color: 0xf1e6cf,
                        spin: 0,
                        gravity: 0,
                        drag: 1.5,
                    });
                break;
        }
    }

    update(dt: number): void {
        this.step(this.puffs, dt);
        this.step(this.confetti, dt);
        this.step(this.planes, dt);
        if (this.snowMesh.visible) this.snow(dt);

        let n = 0;
        for (const p of this.puffs) {
            const t = p.life / p.max;
            const grow = t < 0.25 ? t / 0.25 : 1 - (t - 0.25) / 0.75;
            this.s.setScalar(Math.max(0.001, p.size * (0.5 + grow * 0.8)));
            this.p.set(p.x, p.y, p.z);
            this.q.identity();
            this.puffMesh.setMatrixAt(n, this.m.compose(this.p, this.q, this.s));
            this.puffMesh.setColorAt(n++, this.c.setHex(p.color));
        }
        this.puffMesh.count = n;

        n = 0;
        for (const p of this.confetti) {
            const t = p.life / p.max;
            this.s.setScalar(t > 0.8 ? (1 - t) / 0.2 : 1);
            this.p.set(p.x, p.y, p.z);
            this.q.setFromEuler(this.e.set(p.rx, p.ry, p.rx * 0.5, "XYZ"));
            this.confettiMesh.setMatrixAt(n, this.m.compose(this.p, this.q, this.s));
            this.confettiMesh.setColorAt(n++, this.c.setHex(p.color));
        }
        this.confettiMesh.count = n;

        n = 0;
        for (const p of this.planes) {
            const t = p.life / p.max;
            const wobble = Math.sin(p.life * 5) * 0.25;
            this.s.setScalar(t > 0.85 ? (1 - t) / 0.15 : 1);
            this.p.set(p.x, p.y + Math.sin(p.life * 3) * 0.2, p.z);
            this.q.setFromEuler(this.e.set(-Math.atan2(p.vy, Math.hypot(p.vx, p.vz)), Math.atan2(p.vx, p.vz), wobble, "YXZ"));
            this.planeMesh.setMatrixAt(n, this.m.compose(this.p, this.q, this.s));
            this.planeMesh.setColorAt(n++, this.c.setHex(p.color));
        }
        this.planeMesh.count = n;

        for (const mesh of [this.puffMesh, this.confettiMesh, this.planeMesh]) {
            mesh.instanceMatrix.needsUpdate = true;
            if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
        }
    }

    private snow(dt: number) {
        for (let i = 0; i < this.flakes.length; i++) {
            const f = this.flakes[i]!;
            f.y -= f.v * dt;
            f.phase += dt;
            if (f.y < 0) f.y += SNOW_TOP;
            this.p.set(f.x + Math.sin(f.phase * 0.8) * 0.4, f.y, f.z + Math.cos(f.phase * 0.6) * 0.4);
            this.q.identity();
            this.s.setScalar(1);
            this.snowMesh.setMatrixAt(i, this.m.compose(this.p, this.q, this.s));
        }
        this.snowMesh.instanceMatrix.needsUpdate = true;
    }

    private add(list: Particle[], cap: number, p: Omit<Particle, "life" | "rx" | "ry">) {
        if (list.length >= cap) list.shift();
        list.push({ ...p, life: 0, rx: this.rng() * 6, ry: this.rng() * 6 });
    }

    private step(list: Particle[], dt: number) {
        let w = 0;
        for (const p of list) {
            p.life += dt;
            if (p.life >= p.max) continue;
            const d = Math.exp(-p.drag * dt);
            p.vx *= d;
            p.vz *= d;
            p.vy = p.vy * d - p.gravity * dt;
            p.x += p.vx * dt;
            p.y = Math.max(0.03, p.y + p.vy * dt);
            p.z += p.vz * dt;
            if (p.spin) {
                p.rx += p.spin * dt;
                p.ry += p.spin * 0.7 * dt;
                if (p.y <= 0.03) p.spin = 0;
            }
            list[w++] = p;
        }
        list.length = w;
    }
}
