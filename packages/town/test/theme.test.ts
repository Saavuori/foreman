import { describe, expect, it } from "vitest";
import { THEMES, isChristmasSeason, isThemeId } from "../src/render/theme.ts";

describe("themes", () => {
    it("knows its themes", () => {
        expect(isThemeId("classic")).toBe(true);
        expect(isThemeId("lair")).toBe(true);
        expect(isThemeId("nope")).toBe(false);
        expect(isThemeId(null)).toBe(false);
        expect(THEMES.lair.hallName).toBe("Lair HQ");
    });

    it("runs the Christmas season from 20 November to 6 January", () => {
        expect(isChristmasSeason(new Date(2026, 10, 19))).toBe(false);
        expect(isChristmasSeason(new Date(2026, 10, 20))).toBe(true);
        expect(isChristmasSeason(new Date(2026, 11, 24))).toBe(true);
        expect(isChristmasSeason(new Date(2027, 0, 6))).toBe(true);
        expect(isChristmasSeason(new Date(2027, 0, 7))).toBe(false);
        expect(isChristmasSeason(new Date(2027, 6, 1))).toBe(false);
    });
});
