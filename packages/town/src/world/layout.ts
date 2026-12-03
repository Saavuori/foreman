/**
 * Town geometry. Angles are degrees measured from +x towards +z on the ground plane.
 * With the default isometric camera, 45° is the front of the screen and 225° the back.
 *
 * Built for a few agents and many services: 6 workshop lots on an inner ring, 12 service sites on the
 * outer ring. Both are handed out in first-come order, most visible spots first, so a small session
 * fills the front of town.
 *
 * The rings are spaced so that a workshop, the services beside it and their labels do not crowd each
 * other: service sites 20° apart sit about 7 units apart, workshops about 13. Scenery around the
 * island (rocks, clouds, the volcano) is placed relative to ISLAND_R.
 */

export const ISLAND_R = 24;
export const PLAZA_R = 5.2;
export const RING_R = 8.6;
export const LOT_R = 13.2;
export const LOT_DOOR_R = LOT_R - 1.9;
export const LOT_COUNT = 6;
export const SITE_R = 19.4;
export const SITE_DOOR_R = SITE_R - 1.9;
export const HALL_DOOR_R = 2.9;
export const SPOKE_ANGLES = [45, 135, 225, 315] as const;

export const QUEST_BOARD = { angle: 60, radius: PLAZA_R - 0.2 };

export const lotAngle = (index: number) => index * (360 / LOT_COUNT);

/** Lot indices in the order they're handed out: front of the screen first. */
export const LOT_ORDER = [1, 0, 2, 5, 3, 4];

/** Site slot angles, sitting 20° either side of each lot; slot index = position here, most visible first. */
export const SITE_ANGLES = [40, 80, 20, 340, 100, 320, 140, 280, 160, 260, 200, 220] as const;
export const SITE_COUNT = SITE_ANGLES.length;
export const siteAngle = (slot: number): number => SITE_ANGLES[slot]!;

export const polar = (deg: number, r: number): [number, number] => [Math.cos((deg * Math.PI) / 180) * r, Math.sin((deg * Math.PI) / 180) * r];

/** Which side of the workshop the scaffold goes on (+1 = counter-clockwise tangent). */
export function scaffoldSide(_index: number): 1 | -1 {
    return 1;
}

export interface Lot {
    index: number;
    angle: number;
    x: number;
    z: number;
    /** Set when two agents had to share a lot because every lot was busy. */
    annex: boolean;
}

/**
 * Lot assignment in first-come order (deterministic for a given event order).
 * When every lot is busy, the oldest finished agent's building is packed up to make room;
 * if all agents are still working, the newcomer gets an annex beside an existing building.
 */
export class LotManager {
    private byAgent = new Map<string, Lot>();
    private occupant: (string | undefined)[] = new Array(LOT_COUNT).fill(undefined);
    private finishedAt = new Map<string, number>();
    private annexes = 0;

    assign(agentId: string): Lot {
        const existing = this.byAgent.get(agentId);
        if (existing) return existing;

        let index = LOT_ORDER.find((i) => this.occupant[i] === undefined) ?? -1;
        if (index < 0) index = this.evictOldestFinished();

        const annex = index < 0;
        if (annex) index = LOT_ORDER[this.annexes++ % LOT_COUNT]!;
        const angle = lotAngle(index);
        const [x, z] = polar(angle, LOT_R);
        const lot: Lot = { index, angle, x, z, annex };
        if (!annex) this.occupant[index] = agentId;
        this.byAgent.set(agentId, lot);
        return lot;
    }

    lotOf(agentId: string): Lot | undefined {
        return this.byAgent.get(agentId);
    }

    /** The agent is busy again: its building must not be packed up to make room. */
    markActive(agentId: string): void {
        this.finishedAt.delete(agentId);
    }

    markFinished(agentId: string, t: number): void {
        if (this.byAgent.has(agentId)) this.finishedAt.set(agentId, t);
    }

    release(agentId: string): void {
        const lot = this.byAgent.get(agentId);
        if (!lot) return;
        if (this.occupant[lot.index] === agentId) this.occupant[lot.index] = undefined;
        this.byAgent.delete(agentId);
        this.finishedAt.delete(agentId);
    }

    entries(): IterableIterator<[string, Lot]> {
        return this.byAgent.entries();
    }

    private evictOldestFinished(): number {
        let oldest: string | undefined;
        let oldestT = Infinity;
        for (const [id, t] of this.finishedAt) {
            const lot = this.byAgent.get(id);
            if (lot && !lot.annex && t < oldestT) {
                oldest = id;
                oldestT = t;
            }
        }
        if (!oldest) return -1;
        const index = this.byAgent.get(oldest)!.index;
        this.release(oldest);
        return index;
    }
}

export interface SitePlace {
    slot: number;
    angle: number;
    x: number;
    z: number;
}

/** Service sites appear the first time a service is used, in the next free (most visible) slot. They stay. */
export class SiteSlots {
    private byService = new Map<string, SitePlace>();

    assign(serviceId: string): SitePlace | undefined {
        const existing = this.byService.get(serviceId);
        if (existing) return existing;
        const slot = this.byService.size;
        if (slot >= SITE_COUNT) return undefined;
        const angle = siteAngle(slot);
        const [x, z] = polar(angle, SITE_R);
        const place = { slot, angle, x, z };
        this.byService.set(serviceId, place);
        return place;
    }

    placeOf(serviceId: string): SitePlace | undefined {
        return this.byService.get(serviceId);
    }

    entries(): IterableIterator<[string, SitePlace]> {
        return this.byService.entries();
    }
}
