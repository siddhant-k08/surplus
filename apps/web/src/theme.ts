/**
 * Which way round the page is, and remembering it.
 *
 * Three choices: light, dark, or whatever the operating system says. Dark is the default for a reader
 * who has not chosen. The choice is stamped on the root as `data-theme`; "system" is stamped too, and
 * is the only value that lets the media query decide.
 *
 * The stamp is applied by `public/theme-boot.js` before the first paint, so a light-mode reader never
 * sees a dark page flash first. This module is the same logic for the running app.
 */

export type Choice = "light" | "dark" | "system";

const KEY = "surplus-theme";
const DEFAULT: Choice = "dark";

/** The page background in each scheme, which the browser's own chrome is tinted to match. */
const PAGE = { dark: "#0f0f0f", light: "#f0f0f0" } as const;

const isChoice = (v: unknown): v is Choice => v === "light" || v === "dark" || v === "system";

/** What the reader last chose, or dark when they have not chosen or storage is unavailable. */
export function storedChoice(): Choice {
    try {
        const v = localStorage.getItem(KEY);
        return isChoice(v) ? v : DEFAULT;
    } catch {
        // A private window or blocked site data. Not knowing is the same as not having chosen.
        return DEFAULT;
    }
}

/** The colour for the `theme-color` meta tag that answers one operating system scheme. */
export function chromeColour(choice: Choice, scheme: "light" | "dark"): string {
    return PAGE[choice === "system" ? scheme : choice];
}

/** Puts the choice on the document, and remembers it. */
export function applyChoice(choice: Choice): void {
    document.documentElement.setAttribute("data-theme", choice);
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
        meta.content = chromeColour(choice, meta.media.includes("light") ? "light" : "dark");
    }
    try {
        localStorage.setItem(KEY, choice);
    } catch {
        // The page still honours the choice for this visit; only the memory of it is lost.
    }
}
