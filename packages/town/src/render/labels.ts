import type * as THREE from "three";
import type { IsoCamera } from "./camera.ts";

/**
 * DOM labels pinned to world positions. Cheap at the scale we need (a few dozen).
 *
 * Labels are placed most important first. One below `ALWAYS_SHOWN` (a worker's tag, a service's name)
 * that would cover a label already placed fades out until there is room again, so a crowd never hides
 * who is who. Agents' labels always show, stacking above each other when two land in one place.
 */

export interface LabelSpec {
    at: THREE.Vector3;
    html: string;
    cls?: string;
    /** Higher wins. See `LabelPriority`. */
    priority?: number;
}

export const LabelPriority = {
    workerTag: 1,
    board: 2,
    service: 4,
    agent: 5,
    hall: 5,
    waiting: 6,
} as const;

/** Labels at or above this are never hidden for overlapping: who is who always shows. */
const ALWAYS_SHOWN = 5;
/** How many labels high an always-shown label may stack before it just overlaps. */
const MAX_STACK = 2;
/** Gap kept between labels, in pixels. */
const GAP = 3;
/** Labels sit this far above their anchor (the pill's pointer). */
const LIFT = 8;
/** Frames between measuring every label again. */
const REMEASURE_EVERY = 60;

interface Entry {
    el: HTMLDivElement;
    html: string;
    cls: string;
    w: number;
    h: number;
    hidden: boolean;
}

export class LabelLayer {
    private els = new Map<string, Entry>();
    private frames = 0;
    visible = true;

    constructor(
        private readonly root: HTMLElement,
        private readonly cam: IsoCamera,
    ) {}

    update(specs: Map<string, LabelSpec>): void {
        this.root.style.display = this.visible ? "" : "none";
        if (!this.visible) return;

        // Writes first, then reads, then writes again: one layout per frame at most.
        for (const [key, spec] of specs) {
            let entry = this.els.get(key);
            const cls = `label ${spec.cls ?? ""}`;
            if (!entry) {
                const el = document.createElement("div");
                this.root.appendChild(el);
                entry = { el, html: "", cls: "", w: 0, h: 0, hidden: false };
                this.els.set(key, entry);
            }
            if (entry.html !== spec.html) {
                entry.el.innerHTML = spec.html;
                entry.html = spec.html;
                entry.w = 0;
            }
            if (entry.cls !== cls) {
                entry.el.className = cls;
                entry.cls = cls;
                entry.w = 0;
                // Setting the class dropped "tucked"; placement below puts it back if it still applies.
                entry.hidden = false;
            }
        }
        for (const [key, entry] of this.els) {
            if (!specs.has(key)) {
                entry.el.remove();
                this.els.delete(key);
            }
        }
        // Sizes are measured once per change, and again now and then: a web font arriving late widens every label.
        const remeasure = ++this.frames % REMEASURE_EVERY === 0;
        for (const entry of this.els.values()) {
            if (entry.w === 0 || remeasure) {
                entry.w = entry.el.offsetWidth;
                entry.h = entry.el.offsetHeight;
            }
        }

        const scale = labelScale(this.cam.zoomOverFit);
        const order = [...specs].sort((a, b) => (b[1].priority ?? 0) - (a[1].priority ?? 0));
        const placed: { l: number; r: number; t: number; b: number }[] = [];
        for (const [key, spec] of order) {
            const entry = this.els.get(key)!;
            const p = this.cam.project(spec.at);
            const w = entry.w * scale;
            const h = entry.h * scale;
            const lift = LIFT * scale;
            const box = { l: p.x - w / 2 - GAP, r: p.x + w / 2 + GAP, t: p.y - lift - h - GAP, b: p.y - lift + GAP };
            const overlap = () => placed.find((o) => box.l < o.r && box.r > o.l && box.t < o.b && box.b > o.t);
            const important = (spec.priority ?? 0) >= ALWAYS_SHOWN;
            // An important label that lands on another (two agents sharing a lot) stacks above it instead.
            let dy = 0;
            for (let o = overlap(), tries = 0; important && o && tries < MAX_STACK; o = overlap(), tries++) {
                const up = box.b - o.t;
                box.t -= up;
                box.b -= up;
                dy -= up;
            }
            const hidden = !p.visible || (!important && overlap() !== undefined);
            if (!hidden) placed.push(box);
            if (hidden !== entry.hidden) {
                entry.el.classList.toggle("tucked", hidden);
                entry.hidden = hidden;
            }
            // Scaled about the anchor (transform-origin 0 0 in the stylesheet), so the pointer stays on it.
            entry.el.style.transform = `translate(${p.x.toFixed(1)}px, ${(p.y + dy).toFixed(1)}px) scale(${scale.toFixed(3)}) translate(-50%, calc(-100% - ${LIFT}px))`;
        }
    }
}

/** Labels grow a little as the viewer zooms in past the fitted view, and shrink a little when zoomed out. */
function labelScale(zoomOverFit: number): number {
    return Math.min(1.4, Math.max(0.9, 1 + (zoomOverFit - 1) * 0.2));
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
