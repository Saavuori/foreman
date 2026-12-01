import type * as THREE from "three";
import type { IsoCamera } from "./camera.ts";

/** DOM labels pinned to world positions. Cheap at the scale we need (a few dozen). */

export interface LabelSpec {
    at: THREE.Vector3;
    html: string;
    cls?: string;
}

export class LabelLayer {
    private els = new Map<string, { el: HTMLDivElement; html: string; cls: string }>();
    visible = true;

    constructor(
        private readonly root: HTMLElement,
        private readonly cam: IsoCamera,
    ) {}

    update(specs: Map<string, LabelSpec>): void {
        this.root.style.display = this.visible ? "" : "none";
        for (const [key, spec] of specs) {
            let entry = this.els.get(key);
            const cls = `label ${spec.cls ?? ""}`;
            if (!entry) {
                const el = document.createElement("div");
                this.root.appendChild(el);
                entry = { el, html: "", cls: "" };
                this.els.set(key, entry);
            }
            if (entry.html !== spec.html) {
                entry.el.innerHTML = spec.html;
                entry.html = spec.html;
            }
            if (entry.cls !== cls) {
                entry.el.className = cls;
                entry.cls = cls;
            }
            const p = this.cam.project(spec.at);
            entry.el.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) translate(-50%, calc(-100% - 8px))`;
            entry.el.style.visibility = p.visible ? "visible" : "hidden";
        }
        for (const [key, entry] of this.els) {
            if (!specs.has(key)) {
                entry.el.remove();
                this.els.delete(key);
            }
        }
    }
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
