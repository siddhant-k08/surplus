import { readFileSync } from "node:fs";
import { describe, it, expect, vi, afterEach } from "vitest";
import { chromeColour, storedChoice } from "../src/theme";

/** Runs public/theme-boot.js against a stand-in page and says what it stamped. */
function boot(stored: string | null | Error) {
    const metas = [
        { media: "(prefers-color-scheme: dark)", content: "#0f0f0f" },
        { media: "(prefers-color-scheme: light)", content: "#0f0f0f" },
    ];
    let theme: string | null = null;
    const document = {
        documentElement: { setAttribute: (_: string, v: string) => { theme = v; } },
        querySelectorAll: () => metas,
    };
    const localStorage = {
        getItem: () => {
            if (stored instanceof Error) throw stored;
            return stored;
        },
    };
    const source = readFileSync(new URL("../public/theme-boot.js", import.meta.url), "utf8");
    new Function("document", "localStorage", source)(document, localStorage);
    return { theme, tints: metas.map((m) => m.content) };
}

describe("the theme", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("is dark for a reader who has not chosen, whatever the machine says", () => {
        expect(boot(null)).toEqual({ theme: "dark", tints: ["#0f0f0f", "#0f0f0f"] });
        expect(boot(new Error("blocked"))).toEqual({ theme: "dark", tints: ["#0f0f0f", "#0f0f0f"] });
        vi.stubGlobal("localStorage", { getItem: () => null });
        expect(storedChoice()).toBe("dark");
    });

    it("keeps each of the three choices", () => {
        for (const choice of ["light", "dark", "system"] as const) {
            vi.stubGlobal("localStorage", { getItem: () => choice });
            expect(storedChoice()).toBe(choice);
            expect(boot(choice).theme).toBe(choice);
        }
    });

    it("tints the browser's chrome to match the page", () => {
        expect(boot("light").tints).toEqual(["#f0f0f0", "#f0f0f0"]);
        expect(boot("system").tints).toEqual(["#0f0f0f", "#f0f0f0"]);
        expect(chromeColour("light", "dark")).toBe("#f0f0f0");
        expect(chromeColour("system", "light")).toBe("#f0f0f0");
    });
});
