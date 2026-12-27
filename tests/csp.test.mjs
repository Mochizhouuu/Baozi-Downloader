import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const repo = (rel) => new URL('../' + rel, import.meta.url);
const html = readFileSync(repo('public/index.html'), 'utf8');
const headersText = readFileSync(repo('public/_headers'), 'utf8');

function parseHeaders(text) {
    const blocks = {};
    let current = null;
    for (const raw of text.split(/\r?\n/)) {
        if (!raw.trim() || raw.trim().startsWith('#')) continue;
        if (/^\s/.test(raw)) {
            const idx = raw.indexOf(':');
            if (!current || idx < 0) continue;
            const name = raw.slice(0, idx).trim().toLowerCase();
            const value = raw.slice(idx + 1).trim();
            current[name] = current[name] ? current[name] + ', ' + value : value;
        } else {
            current = {};
            blocks[raw.trim()] = current;
        }
    }
    return blocks;
}

function parseCsp(value) {
    const out = {};
    for (const part of value.split(';')) {
        const tokens = part.trim().split(/\s+/).filter(Boolean);
        if (!tokens.length) continue;
        out[tokens[0].toLowerCase()] = tokens.slice(1);
    }
    return out;
}

const headers = parseHeaders(headersText);
const cspText = headers['/'] && headers['/']['content-security-policy'];
const csp = parseCsp(cspText || '');

test('_headers enforces one consistent CSP on HTML only', () => {
    assert.ok(cspText, 'CSP missing on /');
    assert.equal(headers['/']['content-security-policy'], headers['/index.html']['content-security-policy']);
    assert.equal(headers['/*']['content-security-policy'], undefined, 'do not put CSP on /* (it would apply to sw.js)');
    assert.equal(headers['/sw.js']['content-security-policy'], undefined);
    assert.doesNotMatch(headersText, /Content-Security-Policy-Report-Only/i);
    assert.match(headers['/*']['x-content-type-options'], /^nosniff$/);
    assert.match(headers['/*']['x-frame-options'], /^DENY$/);
    assert.match(headers['/*']['referrer-policy'], /^strict-origin-when-cross-origin$/);
    assert.match(headers['/*']['permissions-policy'], /camera=\(\)/);
});

test('CSP is strict but allows OpenCV WASM, JSZip, fonts, proxy and GA4', () => {
    assert.deepEqual(csp['default-src'], ["'self'"]);
    assert.ok(csp['script-src'].includes("'self'"));
    assert.ok(csp['script-src'].includes("'wasm-unsafe-eval'"), 'OpenCV WASM needs wasm-unsafe-eval');
    assert.ok(csp['script-src'].includes("'unsafe-eval'"), 'official OpenCV.js Embind needs Function constructor');
    assert.ok(!csp['script-src'].includes("'unsafe-inline'"));
    assert.ok(!csp['style-src'].includes("'unsafe-inline'"));
    assert.ok(csp['script-src'].includes('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'));
    assert.ok(csp['script-src'].includes('https://docs.opencv.org/4.14.0/opencv.js'));
    assert.ok(csp['script-src'].includes('https://docs.opencv.org/4.8.0/opencv.js'));
    assert.ok(csp['script-src'].includes('https://*.googletagmanager.com'));
    assert.ok(csp['style-src'].includes('https://fonts.googleapis.com'));
    assert.ok(csp['font-src'].includes('https://fonts.gstatic.com'));
    assert.ok(csp['img-src'].includes('blob:'));
    assert.ok(csp['img-src'].includes('data:'));
    assert.ok(!csp['img-src'].includes('https:'), 'img-src should not allow arbitrary https');
    assert.ok(csp['connect-src'].includes('https://corsproxy.apptamvan12.workers.dev'));
    assert.ok(!csp['connect-src'].some((s) => s.includes('saputroagusdwi0')));
    assert.ok(csp['connect-src'].includes('https://*.google-analytics.com'));
    assert.ok(csp['connect-src'].includes('https://*.analytics.google.com'));
    assert.ok(csp['connect-src'].includes('https://*.googletagmanager.com'));
    assert.ok(csp['connect-src'].includes('data:'), 'OpenCV embedded WASM bootstrap fetches a data: URI');
    assert.deepEqual(csp['worker-src'], ["'self'"]);
    assert.deepEqual(csp['manifest-src'], ["'self'"]);
    assert.deepEqual(csp['object-src'], ["'none'"]);
    assert.deepEqual(csp['frame-src'], ["'none'"]);
    assert.deepEqual(csp['base-uri'], ["'self'"]);
    assert.deepEqual(csp['frame-ancestors'], ["'none'"]);
    assert.deepEqual(csp['form-action'], ["'self'"]);
});

test('JSON-LD inline block is allowed by its exact sha256 hash', () => {
    const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(m, 'JSON-LD block missing');
    const hash = "'sha256-" + createHash('sha256').update(m[1], 'utf8').digest('base64') + "'";
    assert.ok(csp['script-src'].includes(hash), 'CSP must include ' + hash);
    const data = JSON.parse(m[1]);
    assert.equal(data['@type'], 'WebApplication');
});

test('index.html has no inline executable scripts, inline handlers, or inline styles', () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    for (const [, attrs, body] of scripts) {
        if (/type="application\/ld\+json"/.test(attrs)) continue;
        assert.match(attrs, /\bsrc="/, 'script without src: ' + attrs.slice(0, 80));
        assert.equal(body.trim(), '', 'inline script body not allowed');
    }
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'inline event handler found');
    assert.doesNotMatch(html, /javascript:/i);
    assert.doesNotMatch(html, /<style\b/i);
    assert.doesNotMatch(html, /\sstyle\s*=/i);
});

test('theme bootstrap and analytics config are local files loaded in the right order', () => {
    const themeAt = html.indexOf('src="assets/theme-init.js"');
    const cssAt = html.indexOf('href="assets/styles.css"');
    assert.ok(themeAt > 0 && cssAt > 0 && themeAt < cssAt, 'theme-init.js must load before the stylesheet');
    const gtagAt = html.indexOf('https://www.googletagmanager.com/gtag/js');
    const analyticsAt = html.indexOf('src="assets/analytics.js"');
    assert.ok(gtagAt > 0 && analyticsAt > gtagAt, 'analytics.js must follow the async gtag.js loader');
    const theme = readFileSync(repo('public/assets/theme-init.js'), 'utf8');
    assert.match(theme, /baozi_theme/);
    const analytics = readFileSync(repo('public/assets/analytics.js'), 'utf8');
    assert.match(analytics, /G-DKYQFJTSB6/);
    assert.match(analytics, /window\.dataLayer/);
    const sw = readFileSync(repo('public/sw.js'), 'utf8');
    assert.match(sw, /'\/assets\/theme-init\.js'/);
    assert.match(sw, /'\/assets\/analytics\.js'/);
});
