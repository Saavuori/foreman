import { describe, expect, it } from "vitest";
import { ISLAND_R, LOT_COUNT, LOT_ORDER, LotManager, SITE_COUNT, SiteSlots } from "../src/world/layout.ts";
import { NodeId, RoadGraph, pathLength, sampleAlong } from "../src/world/pathing.ts";

describe("road graph", () => {
    const g = new RoadGraph();

    it("routes from Town Hall to every site slot and every lot", () => {
        for (let slot = 0; slot < SITE_COUNT; slot++) {
            const r = g.route(NodeId.hall, NodeId.site(slot));
            expect(r.length).toBeGreaterThan(2);
            expect(r[r.length - 1]).toEqual(g.node(NodeId.site(slot)));
        }
        for (let i = 0; i < LOT_COUNT; i++) expect(g.route(NodeId.hall, NodeId.lotDoor(i)).length).toBeGreaterThan(2);
    });

    it("routes every lot to every site", () => {
        for (let i = 0; i < LOT_COUNT; i++)
            for (let slot = 0; slot < SITE_COUNT; slot++) expect(g.route(NodeId.lotDoor(i), NodeId.site(slot)).length).toBeGreaterThan(1);
    });

    it("never includes the virtual hall node in a walkable route", () => {
        const r = g.route(NodeId.hall, NodeId.site(0));
        expect(r[0]).not.toEqual({ x: 0, z: 0 });
    });

    it("leaves Town Hall by the door nearest the destination", () => {
        // Slot 0 sits at 40°, so the 45° door (positive x and z) is the nearest.
        const first = g.route(NodeId.hall, NodeId.site(0))[0]!;
        expect(first.x).toBeGreaterThan(0);
        expect(first.z).toBeGreaterThan(0);
    });

    it("takes the short way around the ring", () => {
        const near = g.route(NodeId.lotDoor(0), NodeId.lotDoor(1));
        const far = g.route(NodeId.lotDoor(0), NodeId.lotDoor(3));
        expect(pathLength(near)).toBeLessThan(pathLength(far));
    });

    it("keeps every node on the island", () => {
        for (const seg of g.segments) for (const p of [seg.a, seg.b]) expect(Math.hypot(p.x, p.z)).toBeLessThan(ISLAND_R);
    });

    it("tags each site spoke with its slot", () => {
        const slots = new Set(g.segments.filter((s) => s.slot !== undefined).map((s) => s.slot));
        expect(slots.size).toBe(SITE_COUNT);
    });

    it("routes are symmetric in length", () => {
        const there = g.route(NodeId.lotDoor(3), NodeId.site(4));
        const back = g.route(NodeId.site(4), NodeId.lotDoor(3));
        expect(pathLength(there)).toBeCloseTo(pathLength(back));
    });
});

describe("sampleAlong", () => {
    const pts = [
        { x: 0, z: 0 },
        { x: 0, z: 10 },
        { x: 10, z: 10 },
    ];

    it("interpolates and faces the walking direction", () => {
        expect(sampleAlong(pts, 5)).toMatchObject({ x: 0, z: 5 });
        const p = sampleAlong(pts, 15);
        expect(p.x).toBeCloseTo(5);
        expect(p.z).toBeCloseTo(10);
        expect(p.face).toBeCloseTo(Math.PI / 2);
    });

    it("clamps beyond the ends", () => {
        expect(sampleAlong(pts, -3)).toMatchObject({ x: 0, z: 0 });
        expect(sampleAlong(pts, 99)).toMatchObject({ x: 10, z: 10 });
    });

    it("puts opposite directions in opposite lanes", () => {
        const fwd = sampleAlong(pts, 5, 0.3);
        const back = sampleAlong([...pts].reverse(), 15, 0.3);
        expect(back.z).toBeCloseTo(fwd.z);
        expect(Math.sign(fwd.x)).toBe(-Math.sign(back.x));
    });
});

describe("lot manager", () => {
    it("hands out the most visible lots first", () => {
        const m = new LotManager();
        expect(m.assign("a").index).toBe(LOT_ORDER[0]);
        expect(m.assign("b").index).toBe(LOT_ORDER[1]);
        expect(m.assign("a").index).toBe(LOT_ORDER[0]);
    });

    it("never double-books a lot while free lots remain", () => {
        const m = new LotManager();
        const used = new Set<number>();
        for (let i = 0; i < LOT_COUNT; i++) used.add(m.assign(`agent-${i}`).index);
        expect(used.size).toBe(LOT_COUNT);
    });

    it("reuses a released lot", () => {
        const m = new LotManager();
        const first = m.assign("a").index;
        m.assign("b");
        m.release("a");
        expect(m.assign("c").index).toBe(first);
    });

    it("packs up the oldest finished agent when full", () => {
        const m = new LotManager();
        for (let i = 0; i < LOT_COUNT; i++) m.assign(`agent-${i}`);
        m.markFinished("agent-3", 100);
        m.markFinished("agent-5", 50);
        const freed = m.lotOf("agent-5")!.index;
        const lot = m.assign("newcomer");
        expect(lot.index).toBe(freed);
        expect(lot.annex).toBe(false);
        expect(m.lotOf("agent-5")).toBeUndefined();
    });

    it("falls back to an annex when every agent is still busy", () => {
        const m = new LotManager();
        for (let i = 0; i < LOT_COUNT; i++) m.assign(`agent-${i}`);
        expect(m.assign("overflow").annex).toBe(true);
    });
});

describe("site slots", () => {
    it("assigns slots in first-use order and keeps them", () => {
        const s = new SiteSlots();
        expect(s.assign("jira")!.slot).toBe(0);
        expect(s.assign("teams")!.slot).toBe(1);
        expect(s.assign("jira")!.slot).toBe(0);
    });

    it("runs out after every slot is taken", () => {
        const s = new SiteSlots();
        for (let i = 0; i < SITE_COUNT; i++) expect(s.assign(`svc-${i}`)).toBeDefined();
        expect(s.assign("one-too-many")).toBeUndefined();
    });
});
