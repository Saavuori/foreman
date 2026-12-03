import * as THREE from "three";

/**
 * True isometric camera: orthographic, 35.264° down, yaw in 90° steps (eased).
 * Drag to pan, wheel to zoom towards the cursor, Q/E to rotate, WASD/arrows to pan, F to fit.
 *
 * It starts "fitted": zoomed so the whole island fills the stage, whatever the stage's shape, and it
 * stays fitted through resizes until the viewer pans or zooms. `fit()` eases back to that view.
 */

const ELEV = Math.atan(1 / Math.SQRT2);
const DIST = 80;
/** World units visible top to bottom at zoom 1; zoom does the rest. */
const BASE_HEIGHT = 36;
const MAX_ZOOM = 5;
/** How far past the fitted view the viewer may zoom out. */
const MIN_ZOOM_OF_FIT = 0.75;
/** Breathing room around the island when fitted. */
const FIT_MARGIN = 1.04;
/** How far, in world units, the trees on the island's rim rise above its ellipse. Buildings stand further in. */
const RIM_RISE = 1.5;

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
    /** The island's radius, the screen extent `fit` shows (world units), and how far panning may go. */
    private frame = { radius: 18, width: 40, height: 30, panLimit: 17 };
    private fitted = true;
    private easing = false;
    /** A panel drawn over the stage's top-right corner, in pixels. */
    private overlay = { width: 0, height: 0 };
    /** The fitted view for the current stage: its zoom, and the pixels it keeps clear on the right. */
    private fitView = { zoom: 1, inset: 0 };

    constructor(private readonly dom: HTMLElement) {
        this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 400);
        this.bind();
        this.apply();
    }

    /**
     * What "fit" means: a round island of `radius` with things up to `rise` tall above it and its
     * rock hanging below. The island's ellipse on screen is `2r` wide and `2r·sin(elevation)` tall.
     */
    frameIsland(radius: number, rise: number): void {
        this.frame = { radius, width: radius * 2 + 1, height: radius * 2 * Math.sin(ELEV) + rise, panLimit: radius - 1 };
        this.resize(this.width, this.height);
    }

    /** Ease back to the whole island, and keep it fitted through resizes again. */
    fit(): void {
        this.fitted = true;
        this.easing = true;
    }

    /**
     * A panel drawn over the stage's top-right corner (the Tools used list), in pixels; 0 × 0 for none.
     * The fitted view moves the island left and shrinks it only as far as needed to keep it clear.
     */
    setOverlay(width: number, height: number): void {
        if (width === this.overlay.width && height === this.overlay.height) return;
        this.overlay = { width, height };
        this.resize(this.width, this.height);
    }

    resize(width: number, height: number): void {
        this.width = width;
        this.height = height;
        this.fitView = this.computeFit();
        const aspect = width / height;
        const h = BASE_HEIGHT;
        Object.assign(this.camera, { left: (-h * aspect) / 2, right: (h * aspect) / 2, top: h / 2, bottom: -h / 2 });
        // Shifting the view by half the inset puts the target in the middle of the uncovered part.
        const inset = this.fitView.inset;
        if (inset > 0) this.camera.setViewOffset(width, height, inset / 2, 0, width, height);
        else this.camera.clearViewOffset();
        this.camera.zoom = THREE.MathUtils.clamp(this.camera.zoom, this.minZoom(), MAX_ZOOM);
        this.camera.updateProjectionMatrix();
        if (this.fitted) this.snapToFit();
    }

    /** 1 when fitted; above 1 when the viewer has zoomed in. */
    get zoomOverFit(): number {
        return this.camera.zoom / this.fitZoom();
    }

    rotate(dir: 1 | -1): void {
        this.yawGoal += (dir * Math.PI) / 2;
    }

    update(dt: number): void {
        // Ease the yaw towards its goal.
        const k = 1 - Math.exp(-dt * 9);
        this.yaw += (this.yawGoal - this.yaw) * k;
        if (Math.abs(this.yawGoal - this.yaw) < 1e-4) this.yaw = this.yawGoal;

        if (this.easing) {
            const goal = this.fitZoom();
            this.camera.zoom += (goal - this.camera.zoom) * k;
            this.target.multiplyScalar(1 - k);
            if (Math.abs(goal - this.camera.zoom) < 1e-3 && this.target.length() < 1e-2) this.snapToFit();
            this.camera.updateProjectionMatrix();
        }

        // Keyboard pan, in screen directions.
        let fx = 0;
        let rx = 0;
        if (this.keys.has("w") || this.keys.has("arrowup")) fx += 1;
        if (this.keys.has("s") || this.keys.has("arrowdown")) fx -= 1;
        if (this.keys.has("d") || this.keys.has("arrowright")) rx += 1;
        if (this.keys.has("a") || this.keys.has("arrowleft")) rx -= 1;
        if (fx || rx) {
            this.unfit();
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

    /** Zoom at which the island just fits the stage, beside any overlay. */
    private fitZoom(): number {
        return this.fitView.zoom;
    }

    /**
     * The biggest fitted view that keeps the island clear of the overlay. The overlay sits in a corner,
     * where the island's ellipse is narrow, so a small shift is often enough; it gives up at most a
     * third of the stage.
     */
    private computeFit(): { zoom: number; inset: number } {
        const { width: W, height: H } = this;
        const zoomFor = (inset: number) => BASE_HEIGHT / (Math.max(this.frame.height, this.frame.width / ((W - inset) / H)) * FIT_MARGIN);
        const ow = this.overlay.width;
        if (ow <= 0) return { zoom: zoomFor(0), inset: 0 };
        const steps = 8;
        let inset = 0;
        for (let i = 0; i <= steps; i++) {
            inset = Math.min((ow * i) / steps, W / 3);
            if (!this.overlayHits(zoomFor(inset), inset)) break;
        }
        return { zoom: zoomFor(inset), inset };
    }

    /** Whether the back-right quarter of the island, with what stands on it, reaches under the overlay. */
    private overlayHits(zoom: number, inset: number): boolean {
        const ppu = (this.height * zoom) / BASE_HEIGHT;
        const cx = (this.width - inset) / 2;
        const cy = this.height / 2;
        const a = this.frame.radius * ppu;
        const b = this.frame.radius * Math.sin(ELEV) * ppu;
        const left = this.width - this.overlay.width;
        for (let i = 0; i <= 24; i++) {
            const t = (i / 24) * (Math.PI / 2);
            const x = cx + a * Math.cos(t);
            const y = cy - b * Math.sin(t) - RIM_RISE * ppu;
            if (x > left && y < this.overlay.height) return true;
        }
        return false;
    }

    private minZoom(): number {
        return Math.min(this.fitZoom() * MIN_ZOOM_OF_FIT, MAX_ZOOM);
    }

    private snapToFit() {
        this.easing = false;
        this.target.set(0, 0, 0);
        this.camera.zoom = this.fitZoom();
        this.camera.updateProjectionMatrix();
        this.apply();
    }

    /** The viewer moved the view themselves: stop following the fit. */
    private unfit() {
        this.fitted = false;
        this.easing = false;
    }

    private apply() {
        const len = this.target.length();
        const limit = this.frame.panLimit;
        if (len > limit) this.target.multiplyScalar(limit / len);
        const dir = new THREE.Vector3(Math.sin(this.yaw) * Math.cos(ELEV), Math.sin(ELEV), Math.cos(this.yaw) * Math.cos(ELEV));
        this.camera.position.copy(this.target).addScaledVector(dir, DIST);
        this.camera.lookAt(this.target);
        this.camera.updateMatrixWorld();
    }

    /** Zoom by `factor`, keeping the ground point under (clientX, clientY) fixed on screen. */
    private zoomAt(clientX: number, clientY: number, factor: number) {
        this.unfit();
        const before = this.groundAt(clientX, clientY);
        this.camera.zoom = THREE.MathUtils.clamp(this.camera.zoom * factor, this.minZoom(), MAX_ZOOM);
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
            const moved = this.drag.anchor.clone().sub(now);
            if (moved.lengthSq() < 1e-6) return;
            this.unfit();
            this.target.add(moved);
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
        else if (k === "f") this.fit();
        else if (/^(w|a|s|d|arrowup|arrowdown|arrowleft|arrowright)$/.test(k)) this.keys.add(k);
    };

    private onKeyUp = (e: KeyboardEvent) => {
        this.keys.delete(e.key.toLowerCase());
    };

    private onBlur = () => {
        this.keys.clear();
    };
}
