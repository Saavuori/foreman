/**
 * World themes. A theme sets the look of the island, the central building, the scenery, the workers
 * and the light. Service buildings and agent workshops keep their own colours in every theme, because
 * those colours carry meaning (which service, which agent).
 *
 * The Christmas season is a separate switch that layers snow, lights, a tree, Santa hats and gift boxes
 * on top of whichever theme is active.
 */

export type ThemeId = "classic" | "lair";

export interface Theme {
    id: ThemeId;
    name: string;
    /** What the orchestrator's building is called in labels. */
    hallName: string;
    hall: "town-hall" | "lab-tower";
    flora: "forest" | "tropical";
    worker: "villager" | "bot";
    backdrop: "none" | "volcano";
    ground: {
        grass: number;
        grassEdge: number;
        dirt: number;
        rock: number;
        road: number;
        path: number;
        plaza: number;
        plazaEdge: number;
    };
    /** CSS background behind the canvas. */
    sky: string;
    light: { sky: number; ground: number; hemi: number; sun: number; sunIntensity: number };
    beacon: number;
}

export const THEMES: Record<ThemeId, Theme> = {
    classic: {
        id: "classic",
        name: "Classic",
        hallName: "Town Hall",
        hall: "town-hall",
        flora: "forest",
        worker: "villager",
        backdrop: "none",
        ground: {
            grass: 0x8cc56b,
            grassEdge: 0x6fa957,
            dirt: 0xb98257,
            rock: 0x8f6a52,
            road: 0xdcc9a2,
            path: 0xe3d3b0,
            plaza: 0xe9ddc3,
            plazaEdge: 0xcbb994,
        },
        sky: "radial-gradient(ellipse at 50% 35%, #fdf3e1 0%, #cfe6f2 45%, #9cc7e2 100%)",
        light: { sky: 0xfff6e5, ground: 0x8a9bb8, hemi: 1.25, sun: 0xfff1d6, sunIntensity: 2.4 },
        beacon: 0xffd36b,
    },
    lair: {
        id: "lair",
        name: "Lair",
        hallName: "Lair HQ",
        hall: "lab-tower",
        flora: "tropical",
        worker: "bot",
        backdrop: "volcano",
        ground: {
            grass: 0x5f9a6e,
            grassEdge: 0x4a7d59,
            dirt: 0x4b4552,
            rock: 0x3d3846,
            road: 0xa3a9b3,
            path: 0xb8bdc6,
            plaza: 0x8e95a1,
            plazaEdge: 0x6f7787,
        },
        sky: "radial-gradient(ellipse at 50% 30%, #ffd9a8 0%, #c9a2c9 38%, #5d5b9a 75%, #34345e 100%)",
        light: { sky: 0xffe6d0, ground: 0x4b4470, hemi: 1.1, sun: 0xffd2a8, sunIntensity: 2.3 },
        beacon: 0x7cf2c0,
    },
};

/** Snow and winter light, applied on top of a theme for the Christmas season. */
export const WINTER = {
    grass: 0xf3f7fb,
    grassEdge: 0xdbe6ee,
    plaza: 0xeef1f4,
    road: 0xc9d0da,
    path: 0xd6dce4,
    sky: {
        classic: "radial-gradient(ellipse at 50% 30%, #ffffff 0%, #dfe9f5 40%, #a9c0dc 100%)",
        lair: "radial-gradient(ellipse at 50% 30%, #e9e4ff 0%, #a9a3d6 40%, #3f3f73 100%)",
    } as Record<ThemeId, string>,
};

export interface WorldLook {
    theme: Theme;
    christmas: boolean;
}

/** Christmas season: 20 November to 6 January. */
export function isChristmasSeason(d: Date): boolean {
    const m = d.getMonth();
    const day = d.getDate();
    return (m === 10 && day >= 20) || m === 11 || (m === 0 && day <= 6);
}

export function isThemeId(s: string | null | undefined): s is ThemeId {
    return s === "classic" || s === "lair";
}
