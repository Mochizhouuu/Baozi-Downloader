import { expect } from '@playwright/test';
import { deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PROXY = 'https://corsproxy.apptamvan12.workers.dev';
export const APP_REFERER = 'https://appgb.baozimh.com/';
export const CHAPTER_URL = 'https://www.twmanga.com/comic/chapter/uji/1.html';

const JSZIP_PATH = fileURLToPath(new URL('../../node_modules/jszip/dist/jszip.min.js', import.meta.url));
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function crc32(buf) {
    let crc = 0xffffffff;
    for (let n = 0; n < buf.length; n++) {
        let c = (crc ^ buf[n]) & 0xff;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
}

// Deterministic noisy RGB PNG: big enough (>1 KB) to pass the client's image
// sanity checks, and visually/template-wise unlike the banner references.
export function makeNoisePng(width = 320, height = 480, seed = 1) {
    const stride = width * 3 + 1;
    const raw = Buffer.alloc(stride * height);
    let s = (seed >>> 0) || 1;
    for (let y = 0; y < height; y++) {
        raw[y * stride] = 0;
        for (let x = 0; x < width; x++) {
            s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
            const i = y * stride + 1 + x * 3;
            raw[i] = 32 + ((s >>> 24) % 192);
            raw[i + 1] = 32 + ((s >>> 16) % 192);
            raw[i + 2] = 32 + ((s >>> 8) % 192);
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;  // bit depth
    ihdr[9] = 2;  // color type: RGB
    return Buffer.concat([
        PNG_SIGNATURE,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(raw, { level: 1 })),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
}

export function chapterHtml(title = 'Chapter Uji') {
    return `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><title>${title} - Baozi</title></head>
<body><span class="title">${title}</span>
<div class="chapter-content">
<img src="https://static-tw.baozimh.com/comic/uji/1.png" data-index="0" alt="">
<img src="https://static-tw.baozimh.com/comic/uji/2.png" data-index="1" alt="">
</div></body></html>`;
}

const CORS_HEADERS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type'
};

function isAnalyticsHost(hostname) {
    return /(^|\.)(googletagmanager\.com|google-analytics\.com|analytics\.google\.com)$/i.test(hostname);
}

// One catch-all route keeps browser tests hermetic and offline-safe:
// - localhost is served by scripts/serve-site.mjs;
// - JSZip comes from the pinned devDependency (same bytes as the CDN build);
// - fonts/analytics are stubbed so no third-party network is needed;
// - proxy calls go to the caller's handler (or a harmless stub).
export async function installNetworkStub(context, options = {}) {
    const proxyRequests = [];
    await context.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return route.continue();

        if (url.origin === PROXY) {
            if (request.method() === 'OPTIONS') {
                return route.fulfill({ status: 204, headers: CORS_HEADERS, body: '' });
            }
            let target = null;
            const rawTarget = url.searchParams.get('url');
            if (rawTarget) {
                try { target = new URL(rawTarget); } catch (e) { target = null; }
            }
            const entry = { request, url, target, rawTarget, referer: url.searchParams.get('referer'), postData: request.postData() };
            proxyRequests.push(entry);
            if (options.proxyHandler) {
                const handled = await options.proxyHandler(route, entry, CORS_HEADERS);
                if (handled !== false) return;
            }
            if (!target) {
                return route.fulfill({ status: 200, headers: CORS_HEADERS, contentType: 'text/javascript', body: 'ok' });
            }
            return route.fulfill({
                status: 502,
                headers: CORS_HEADERS,
                contentType: 'application/json',
                body: JSON.stringify({ error: 'proxy tidak dimock' })
            });
        }

        if (url.hostname === 'cdnjs.cloudflare.com' && url.pathname.endsWith('/jszip.min.js')) {
            return route.fulfill({
                status: 200,
                contentType: 'application/javascript; charset=utf-8',
                body: readFileSync(JSZIP_PATH)
            });
        }
        if (url.hostname === 'fonts.googleapis.com') {
            return route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: '' });
        }
        if (url.hostname === 'fonts.gstatic.com') {
            return route.fulfill({ status: 200, contentType: 'font/woff2', body: '' });
        }
        if (isAnalyticsHost(url.hostname)) {
            const isScript = url.pathname.startsWith('/gtag/js') || url.pathname.endsWith('.js');
            return route.fulfill({
                status: 200,
                contentType: isScript ? 'application/javascript' : 'text/plain',
                body: isScript ? '/* analytics stub */' : ''
            });
        }
        return route.abort('blockedbyclient');
    });
    return { proxyRequests };
}

// Records CSP violations and uncaught errors so tests can fail loudly.
export async function trackPageHealth(page) {
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    await page.addInitScript(() => {
        window.__cspViolations = [];
        window.addEventListener('securitypolicyviolation', (event) => {
            window.__cspViolations.push({
                directive: event.violatedDirective,
                effectiveDirective: event.effectiveDirective,
                blockedURI: event.blockedURI,
                disposition: event.disposition
            });
        });
    });
    return {
        pageErrors,
        consoleErrors,
        cspViolations: () => page.evaluate(() => window.__cspViolations || [])
    };
}

export async function waitForEngineReady(page, timeout = 90000) {
    await expect(page.locator('#engineTag')).toHaveClass(/\bready\b/, { timeout });
    await expect(page.locator('#engineTagText')).toContainText('OpenCV: ready', { timeout: 5000 });
}
