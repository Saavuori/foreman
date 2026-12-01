import * as THREE from "three";

/**
 * True isometric camera: orthographic, 35.264° down, yaw in 90° steps (eased).
 * Drag to pan, wheel to zoom towards the cursor, Q/E to rotate, WASD/arrows to pan.
 */

const ELEV = Math.atan(1 / Math.SQRT2);
const DIST = 80;
const MIN_ZOOM = 0.6;
const MAX_ZOOM = 5;
const PAN_LIMIT = 17;
/** On narrow (portrait) screens, keep at least this much of the world visible across. */
const MIN_VIEW_WIDTH = 40;

export class IsoCamera {
    readonly camera: THREE.OrthographicCamera;
    readonly target = new THREE.Vector3(0, 0, 0);
    private yaw = Math.PI / 4;
    private yawGoal = Math.PI / 4;
    private keys = new Set<string>();
    private drag?: { anchor: THREE.Vector3; pointerId: number };
    private pointers = new Map<number, { x: number; y: number }>();
    private pinchDist = 0;
    private raycaster = new THREE.Raycaster();
    private ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    private width = 1;
    private height = 1;

    constructor(
        private readonly dom: HTMLElement,
        private readonly viewHeight = 36,
    ) {
        this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 400);
        this.bind();
        this.apply();
    }

    resize(width: number, height: number): void {
        this.width = width;
        this.height = height;
        const aspect = width / height;
        const h = aspect < 1 ? Math.max(this.viewHeight, MIN_VIEW_WIDTH / aspect) : this.viewHeight;
        Object.assign(this.camera, { left: (-h * aspect) / 2, right: (h * aspect) / 2, top: h / 2, bottom: -h / 2 });
        this.camera.updateProjectionMatrix();
    }

    rotate(dir: 1 | -1): void {
        this.yawGoal += (dir * Math.PI) / 2;
    }

    update(dt: number): void {
        // Ease the yaw towards its goal.
        const k = 1 - Math.exp(-dt * 9);
        this.yaw += (this.yawGoal - this.yaw) * k;
        if (Math.abs(this.yawGoal - this.yaw) < 1e-4) this.yaw = this.yawGoal;

        // Keyboard pan, in screen directions.
        let fx = 0;
        let rx = 0;
        if (this.keys.has("w") || this.keys.has("arrowup")) fx += 1;
        if (this.keys.has("s") || this.keys.has("arrowdown")) fx -= 1;
        if (this.keys.has("d") || this.keys.has("arrowright")) rx += 1;
        if (this.keys.has("a") || this.keys.has("arrowleft")) rx -= 1;
        if (fx || rx) {
            const speed = (14 * dt) / this.camera.zoom;
            const fwd = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
            const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
            this.target.addScaledVector(fwd, fx * speed).addScaledVector(right, rx * speed);
        }
        this.apply();
    }

    /** The point on the ground under a screen position (client pixels). */
    groundAt(clientX: number, clientY: number): THREE.Vector3 | undefined {
        const rect = this.dom.getBoundingClientRect();
        const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
        this.raycaster.setFromCamera(ndc, this.camera);
        return this.raycaster.ray.intersectPlane(this.ground, new THREE.Vector3()) ?? undefined;
    }

    /** Project a world point to client pixels. */
    project(v: THREE.Vector3): { x: number; y: number; visible: boolean } {
        const p = v.clone().project(this.camera);
        return { x: ((p.x + 1) / 2) * this.width, y: ((1 - p.y) / 2) * this.height, visible: Math.abs(p.x) < 1.2 && Math.abs(p.y) < 1.2 };
    }

    private apply() {
        const len = this.target.length();
        if (len > PAN_LIMIT) this.target.multiplyScalar(PAN_LIMIT / len);
        const dir = new THREE.Vector3(Math.sin(this.yaw) * Math.cos(ELEV), Math.sin(ELEV), Math.cos(this.yaw) * Math.cos(ELEV));
        this.camera.position.copy(this.target).addScaledVector(dir, DIST);
        this.camera.lookAt(this.target);
        this.camera.updateMatrixWorld();
    }

    /** Zoom by `factor`, keeping the ground point under (clientX, clientY) fixed on screen. */
    private zoomAt(clientX: number, clientY: number, factor: number) {
        const before = this.groundAt(clientX, clientY);
        this.camera.zoom = THREE.MathUtils.clamp(this.camera.zoom * factor, MIN_ZOOM, MAX_ZOOM);
        this.camera.updateProjectionMatrix();
        this.camera.updateMatrixWorld();
        const after = this.groundAt(clientX, clientY);
        if (before && after) this.target.add(before.sub(after));
        this.apply();
    }

    private pinchSpread(): number {
        const [a, b] = [...this.pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    private bind() {
        const el = this.dom;
        el.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (this.pointers.size === 2) {
                // Second finger: switch from panning to pinch-zoom.
                this.drag = undefined;
                this.pinchDist = this.pinchSpread();
                return;
            }
            const anchor = this.groundAt(e.clientX, e.clientY);
            if (!anchor) return;
            this.drag = { anchor, pointerId: e.pointerId };
            el.setPointerCapture(e.pointerId);
            el.style.cursor = "grabbing";
        });
        el.addEventListener("pointermove", (e) => {
            if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (this.pointers.size === 2 && this.pinchDist > 0) {
                const d = this.pinchSpread();
                const [a, b] = [...this.pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
                this.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, d / this.pinchDist);
                this.pinchDist = d;
                return;
            }
            if (!this.drag || e.pointerId !== this.drag.pointerId) return;
            const now = this.groundAt(e.clientX, e.clientY);
            if (!now) return;
            this.target.add(this.drag.anchor.clone().sub(now));
            this.apply();
        });
        const end = (e: PointerEvent) => {
            this.pointers.delete(e.pointerId);
            if (this.pointers.size < 2) this.pinchDist = 0;
            if (this.drag?.pointerId === e.pointerId) this.drag = undefined;
            el.style.cursor = "";
        };
        el.addEventListener("pointerup", end);
        el.addEventListener("pointercancel", end);

        el.addEventListener(
            "wheel",
            (e) => {
                e.preventDefault();
                this.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015));
            },
            { passive: false },
        );

        window.addEventListener("keydown", this.onKeyDown);
        window.addEventListener("keyup", this.onKeyUp);
        window.addEventListener("blur", this.onBlur);
    }

    /** Stop listening to the keyboard (the canvas's own listeners go with the canvas). */
    dispose(): void {
        window.removeEventListener("keydown", this.onKeyDown);
        window.removeEventListener("keyup", this.onKeyUp);
        window.removeEventListener("blur", this.onBlur);
        this.keys.clear();
    }

    private onKeyDown = (e: KeyboardEvent) => {
        // Leave typing alone: the town lives inside an app with forms and a command palette.
        const t = e.target as HTMLElement | null;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const k = e.key.toLowerCase();
        if (k === "q") this.rotate(-1);
        else if (k === "e") this.rotate(1);
        else if (/^(w|a|s|d|arrowup|arrowdown|arrowleft|arrowright)$/.test(k)) this.keys.add(k);
    };

    private onKeyUp = (e: KeyboardEvent) => {
        this.keys.delete(e.key.toLowerCase());
    };

    private onBlur = () => {
        this.keys.clear();
    };
}
