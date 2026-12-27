/* Runs before the stylesheet so the stored theme is applied without a flash.
 * Kept as a local file so the enforced CSP needs no 'unsafe-inline' script. */
(function () {
    try {
        var t = localStorage.getItem('baozi_theme');
        if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
    } catch (e) {}
})();
