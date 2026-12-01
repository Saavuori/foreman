import {
    HALL_DOOR_R,
    LOT_COUNT,
    LOT_DOOR_R,
    LOT_R,
    PLAZA_R,
    QUEST_BOARD,
    RING_R,
    SITE_COUNT,
    SITE_DOOR_R,
    SPOKE_ANGLES,
    lotAngle,
    polar,
    scaffoldSide,
    siteAngle,
} from "./layout.ts";

export interface Vec2 {
    x: number;
    z: number;
}

interface Node extends Vec2 {
    id: string;
    edges: { to: string; cost: number }[];
    /** Virtual nodes (like the hall's interior) are routed through but never walked to. */
    virtual?: boolean;
}

export const NodeId = {
    hall: "hall",
    board: "board",
    lotDoor: (i: number) => `lot:${i}`,
    scaffold: (i: number) => `scaffold:${i}`,
    site: (slot: number) => `site:${slot}`,
};

/** A road edge, exposed so the renderer can draw exactly the roads workers walk on. */
export interface RoadSegment {
    a: Vec2;
    b: Vec2;
    kind: "road" | "path";
    /** Set for a site's spoke, drawn only once that site exists. */
    slot?: number;
}

const PLAZA_RING_R = PLAZA_R - 0.7;
const PLAZA_STEP = 15;
/** Ring nodes every 5° so lots (every 60°), sites (every 20°) and spokes (45°) all land on one. */
const RING_STEP = 5;

/**
 * The town's walkable network: a ring road, spokes from the plaza, and short paths to every lot and site.
 * Workers route over it with A*; routes are cached.
 */
export class RoadGraph {
    private nodes = new Map<string, Node>();
    private cache = new Map<string, Vec2[]>();
    readonly segments: RoadSegment[] = [];

    constructor() {
        this.build();
    }

    node(id: string): Vec2 {
        const n = this.nodes.get(id);
        if (!n) throw new Error(`Unknown node ${id}`);
        return { x: n.x, z: n.z };
    }

    has(id: string): boolean {
        return this.nodes.has(id);
    }

    /** Shortest walkable route between two nodes, as a list of points (virtual nodes excluded). */
    route(from: string, to: string): Vec2[] {
        const key = `${from}>${to}`;
        const cached = this.cache.get(key);
        if (cached) return cached;
        const ids = this.astar(from, to);
        const pts = ids.filter((id) => !this.nodes.get(id)!.virtual).map((id) => this.node(id));
        this.cache.set(key, pts);
        return pts;
    }

    private astar(from: string, to: string): string[] {
        const goal = this.nodes.get(to);
        if (!this.nodes.has(from) || !goal) throw new Error(`No route ${from} → ${to}`);
        const h = (id: string) => {
            const n = this.nodes.get(id)!;
            return Math.hypot(n.x - goal.x, n.z - goal.z);
        };
        const g = new Map<string, number>([[from, 0]]);
        const f = new Map<string, number>([[from, h(from)]]);
        const came = new Map<string, string>();
        const open = new Set([from]);
        while (open.size) {
            let cur = "";
            let best = Infinity;
            for (const id of open) {
                const v = f.get(id)!;
                if (v < best) {
                    best = v;
                    cur = id;
                }
            }
            if (cur === to) {
                const path = [cur];
                while (came.has(path[0]!)) path.unshift(came.get(path[0]!)!);
                return path;
            }
            open.delete(cur);
            for (const { to: nb, cost } of this.nodes.get(cur)!.edges) {
                // Virtual nodes are endpoints only; walking "through" the hall would be a teleport.
                if (nb !== to && this.nodes.get(nb)!.virtual) continue;
                const tentative = g.get(cur)! + cost;
                if (tentative < (g.get(nb) ?? Infinity)) {
                    came.set(nb, cur);
                    g.set(nb, tentative);
                    f.set(nb, tentative + h(nb));
                    open.add(nb);
                }
            }
        }
        throw new Error(`No route ${from} → ${to}`);
    }

    private add(id: string, x: number, z: number, virtual = false) {
        this.nodes.set(id, { id, x, z, edges: [], virtual });
    }

    private link(a: string, b: string, kind: RoadSegment["kind"] | null = "road", cost?: number, slot?: number) {
        const na = this.nodes.get(a)!;
        const nb = this.nodes.get(b)!;
        const c = cost ?? Math.hypot(na.x - nb.x, na.z - nb.z);
        na.edges.push({ to: b, cost: c });
        nb.edges.push({ to: a, cost: c });
        if (kind) this.segments.push({ a: { x: na.x, z: na.z }, b: { x: nb.x, z: nb.z }, kind, slot });
    }

    private build() {
        // Town Hall: a virtual interior connected to four doors, so the orchestrator leaves by the nearest one.
        this.add(NodeId.hall, 0, 0, true);
        for (const a of SPOKE_ANGLES) {
            const [x, z] = polar(a, HALL_DOOR_R);
            this.add(`hallDoor:${a}`, x, z);
            this.link(NodeId.hall, `hallDoor:${a}`, null, 0);
        }

        // Plaza ring.
        for (let a = 0; a < 360; a += PLAZA_STEP) {
            const [x, z] = polar(a, PLAZA_RING_R);
            this.add(`plaza:${a}`, x, z);
        }
        for (let a = 0; a < 360; a += PLAZA_STEP) this.link(`plaza:${a}`, `plaza:${(a + PLAZA_STEP) % 360}`, null);
        for (const a of SPOKE_ANGLES) this.link(`hallDoor:${a}`, `plaza:${a}`, null);

        // Quest board stands at the plaza's edge.
        const [bx, bz] = polar(QUEST_BOARD.angle, QUEST_BOARD.radius - 0.9);
        this.add(NodeId.board, bx, bz);
        this.link(NodeId.board, `plaza:${QUEST_BOARD.angle}`, null);

        // Ring road.
        for (let a = 0; a < 360; a += RING_STEP) {
            const [x, z] = polar(a, RING_R);
            this.add(`ring:${a}`, x, z);
        }
        for (let a = 0; a < 360; a += RING_STEP) this.link(`ring:${a}`, `ring:${(a + RING_STEP) % 360}`, null);

        // Spokes from plaza to ring.
        for (const a of SPOKE_ANGLES) this.link(`plaza:${a}`, `ring:${a}`);

        // Workshop lots: a short path from the ring to each door, and a scaffold spot beside the building.
        for (let i = 0; i < LOT_COUNT; i++) {
            const a = lotAngle(i);
            const [dx, dz] = polar(a, LOT_DOOR_R);
            this.add(NodeId.lotDoor(i), dx, dz);
            this.link(`ring:${a}`, NodeId.lotDoor(i), "path");

            const side = scaffoldSide(i);
            const tangent: [number, number] = [-Math.sin((a * Math.PI) / 180) * side, Math.cos((a * Math.PI) / 180) * side];
            const corner = `scaffoldCorner:${i}`;
            this.add(corner, dx + tangent[0] * 2.25, dz + tangent[1] * 2.25);
            const [sx, sz] = polar(a, LOT_R - 0.3);
            this.add(NodeId.scaffold(i), sx + tangent[0] * 2.25, sz + tangent[1] * 2.25);
            this.link(NodeId.lotDoor(i), corner, null);
            this.link(corner, NodeId.scaffold(i), null);
        }

        // Service site slots: a spoke from the ring out to each slot's door.
        for (let slot = 0; slot < SITE_COUNT; slot++) {
            const a = siteAngle(slot);
            const [x, z] = polar(a, SITE_DOOR_R);
            this.add(NodeId.site(slot), x, z);
            this.link(`ring:${a}`, NodeId.site(slot), "road", undefined, slot);
        }
    }
}

/** Total length of a polyline. */
export function pathLength(pts: readonly Vec2[]): number {
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.z - pts[i - 1]!.z);
    return len;
}

/**
 * Position along a polyline at distance `s`, offset sideways by `lane` (positive = right-hand side),
 * so walkers going opposite ways pass each other instead of overlapping.
 */
export function sampleAlong(pts: readonly Vec2[], s: number, lane = 0): { x: number; z: number; face: number } {
    if (pts.length === 1) return { x: pts[0]!.x, z: pts[0]!.z, face: 0 };
    let remaining = Math.max(0, s);
    for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1]!;
        const b = pts[i]!;
        const seg = Math.hypot(b.x - a.x, b.z - a.z);
        if (remaining <= seg || i === pts.length - 1) {
            const f = seg > 0 ? Math.min(1, remaining / seg) : 1;
            const dx = seg > 0 ? (b.x - a.x) / seg : 0;
            const dz = seg > 0 ? (b.z - a.z) / seg : 1;
            // Right-hand normal of the walking direction on the xz plane.
            return { x: a.x + (b.x - a.x) * f - dz * lane, z: a.z + (b.z - a.z) * f + dx * lane, face: Math.atan2(dx, dz) };
        }
        remaining -= seg;
    }
    const last = pts[pts.length - 1]!;
    return { x: last.x, z: last.z, face: 0 };
}
