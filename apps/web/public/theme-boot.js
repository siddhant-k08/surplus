/*
 * The reader's theme, stamped before the first paint.
 *
 * A separate file rather than an inline script because the app sends `script-src 'self'`, which
 * blocks inline execution. Weakening the policy to save one request would be trading a real security
 * control for a cosmetic one; this costs a same-origin file that is a few hundred bytes.
 *
 * Blocking on purpose, and placed above the stylesheet: it has to run before anything paints, or a
 * reader who chose light sees the dark page first and then watches it turn over.
 *
 * Dark unless the reader chose otherwise. `src/theme.ts` is the same logic for the running app.
 */
(function () {
    var choice = "dark";
    try {
        var stored = localStorage.getItem("surplus-theme");
        if (stored === "light" || stored === "system") choice = stored;
    } catch (e) {
        /* A private window or blocked site data: the default applies. */
    }
    document.documentElement.setAttribute("data-theme", choice);
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) {
        var scheme = choice;
        if (choice === "system") scheme = metas[i].media.indexOf("light") >= 0 ? "light" : "dark";
        metas[i].content = scheme === "light" ? "#f0f0f0" : "#0f0f0f";
    }
})();
