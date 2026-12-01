import * as THREE from "three";

/** Low-poly building blocks shared by every scene module. */

export interface MatOpts {
    emissive?: number;
    emissiveIntensity?: number;
    transparent?: boolean;
    opacity?: number;
    metalness?: number;
    roughness?: number;
    side?: THREE.Side;
}

/** A material cache. Static scenery shares one; each workshop owns one so it can be dimmed on its own. */
export class Mats {
    private cache = new Map<string, THREE.MeshStandardMaterial>();

    get(color: number, o: MatOpts = {}): THREE.MeshStandardMaterial {
        const key = `${color}|${JSON.stringify(o)}`;
        let m = this.cache.get(key);
        if (!m) {
            m = new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.85, metalness: 0, ...o });
            if (o.emissive !== undefined) m.emissive = new THREE.Color(o.emissive);
            this.cache.set(key, m);
        }
        return m;
    }

    glow(color: number, intensity = 1.4): THREE.MeshStandardMaterial {
        return this.get(color, { emissive: color, emissiveIntensity: intensity });
    }

    all(): THREE.MeshStandardMaterial[] {
        return [...this.cache.values()];
    }

    dispose(): void {
        for (const m of this.cache.values()) m.dispose();
        this.cache.clear();
    }
}

type Paint = number | THREE.Material;

export class Kit {
    constructor(
        readonly mats: Mats,
        readonly root: THREE.Object3D,
    ) {}

    private mat(p: Paint): THREE.Material {
        return typeof p === "number" ? this.mats.get(p) : p;
    }

    mesh(geo: THREE.BufferGeometry, p: Paint, x = 0, y = 0, z = 0, parent: THREE.Object3D = this.root): THREE.Mesh {
        const m = new THREE.Mesh(geo, this.mat(p));
        m.position.set(x, y, z);
        m.castShadow = true;
        m.receiveShadow = true;
        parent.add(m);
        return m;
    }

    box(w: number, h: number, d: number, p: Paint, x = 0, y = 0, z = 0, parent?: THREE.Object3D): THREE.Mesh {
        return this.mesh(new THREE.BoxGeometry(w, h, d), p, x, y, z, parent);
    }

    cyl(rt: number, rb: number, h: number, p: Paint, x = 0, y = 0, z = 0, parent?: THREE.Object3D, seg = 12): THREE.Mesh {
        return this.mesh(new THREE.CylinderGeometry(rt, rb, h, seg), p, x, y, z, parent);
    }

    sph(r: number, p: Paint, x = 0, y = 0, z = 0, parent?: THREE.Object3D, seg = 10): THREE.Mesh {
        return this.mesh(new THREE.SphereGeometry(r, seg, Math.max(6, Math.floor(seg * 0.7))), p, x, y, z, parent);
    }

    cone(r: number, h: number, p: Paint, x = 0, y = 0, z = 0, parent?: THREE.Object3D, seg = 8): THREE.Mesh {
        return this.mesh(new THREE.ConeGeometry(r, h, seg), p, x, y, z, parent);
    }

    group(x = 0, y = 0, z = 0, parent: THREE.Object3D = this.root): THREE.Group {
        const g = new THREE.Group();
        g.position.set(x, y, z);
        parent.add(g);
        return g;
    }

    /** A gabled roof: triangular prism of width w (x), depth d (z), height h, sitting at y. */
    gable(w: number, d: number, h: number, y: number, p: Paint, parent?: THREE.Object3D, overhang = 0.2): THREE.Mesh {
        const shape = new THREE.Shape();
        shape.moveTo(-w / 2 - overhang, 0);
        shape.lineTo(w / 2 + overhang, 0);
        shape.lineTo(0, h);
        shape.closePath();
        const geo = new THREE.ExtrudeGeometry(shape, { depth: d + overhang * 2, bevelEnabled: false });
        geo.translate(0, 0, -(d + overhang * 2) / 2);
        return this.mesh(geo, p, 0, y, 0, parent);
    }

    /** A row of n windows on the +z face of a box of width w and depth d. */
    windows(w: number, d: number, y: number, n: number, p: Paint, parent?: THREE.Object3D, face: 1 | -1 = 1): void {
        for (let i = 0; i < n; i++) {
            const o = (i - (n - 1) / 2) * (w / n);
            this.box(0.42, 0.5, 0.05, p, o, y, (face * d) / 2 + face * 0.02, parent);
        }
    }
}

const glowTextures = new Map<string, THREE.Texture>();

/** A soft additive glow sprite. */
export function glowSprite(color: string, size: number, opacity = 0.85): THREE.Sprite {
    let tex = glowTextures.get(color);
    if (!tex) {
        const c = document.createElement("canvas");
        c.width = c.height = 128;
        const g = c.getContext("2d")!;
        const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
        gr.addColorStop(0, color);
        gr.addColorStop(1, "rgba(255,255,255,0)");
        g.fillStyle = gr;
        g.fillRect(0, 0, 128, 128);
        tex = new THREE.CanvasTexture(c);
        glowTextures.set(color, tex);
    }
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, opacity, blending: THREE.AdditiveBlending }));
    s.scale.set(size, size, 1);
    return s;
}

/** Paint a geometry with a flat vertex color so several parts can be merged into one instanced mesh. */
export function painted(geo: THREE.BufferGeometry, color: number, matrix?: THREE.Matrix4): THREE.BufferGeometry {
    const g = geo.index ? geo.toNonIndexed() : geo;
    if (matrix) g.applyMatrix4(matrix);
    const c = new THREE.Color(color);
    const n = g.getAttribute("position").count;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
        arr[i * 3] = c.r;
        arr[i * 3 + 1] = c.g;
        arr[i * 3 + 2] = c.b;
    }
    g.setAttribute("color", new THREE.BufferAttribute(arr, 3));
    if (!g.attributes.uv) g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    return g;
}

export const T = (x: number, y: number, z: number) => new THREE.Matrix4().makeTranslation(x, y, z);
export const Rx = (a: number) => new THREE.Matrix4().makeRotationX(a);
export const Ry = (a: number) => new THREE.Matrix4().makeRotationY(a);
export const Rz = (a: number) => new THREE.Matrix4().makeRotationZ(a);
export const S3 = (x: number, y: number, z: number) => new THREE.Matrix4().makeScale(x, y, z);
export const chain = (...ms: THREE.Matrix4[]) => ms.reduce((acc, m) => acc.multiply(m), new THREE.Matrix4());

export const hex = (c: number) => `#${c.toString(16).padStart(6, "0")}`;
