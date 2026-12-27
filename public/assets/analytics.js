/* Google Analytics (GA4) bootstrap. The gtag.js loader itself is loaded
 * asynchronously in index.html; this small local file replaces the inline
 * config snippet so script-src can stay free of 'unsafe-inline'. */
window.dataLayer = window.dataLayer || [];
window.gtag = window.gtag || function gtag() {
    window.dataLayer.push(arguments);
};
window.gtag('js', new Date());
window.gtag('config', 'G-DKYQFJTSB6');
