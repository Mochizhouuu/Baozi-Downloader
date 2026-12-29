import test, { after as afterAll } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import {
    BAOZI_APP_HOSTS,
    ALLOWED_CHAPTER_HOSTS,
    STATIC_IMAGE_HOST,
    IMAGE_HOST_SUFFIXES,
    isAllowedChapterHost,
    isAllowedImageUrl,
    convertChapterUrlCandidates,
    convertImageUrl,
    normalizeChapterInput,
    describeInputProblem,
    describeDownloadError,
    describeReportError,
    originalWatermarkedUrl,
    parseDataIndex,
    pickFromSrcset,
    formatThresholdValue,
    isBannerMatch,
    planBannerCrops,
    sniffImageType,
    mapWithConcurrency,
    extractImageLinks
} from '../public/assets/core.js';
import { validateTargetUrl, isAllowedHost } from '../worker/index.js';

const dom = new JSDOM('');
const DOMParserImpl = dom.window.DOMParser;
afterAll(() => { dom.window.close(); });
const STATIC = 'https://static-tw.baozimh.com';

function extract(html, baseUrl = 'https://www.twmanga.com/comic/chapter/slug/1.html') {
    return extractImageLinks(html, baseUrl, DOMParserImpl);
}

test('chapter hosts and image hosts stay aligned with the worker allowlist', () => {
    assert.deepEqual(ALLOWED_CHAPTER_HOSTS, [
        'twmanga.com', 'www.twmanga.com', 'tw.twmanga.com', 'cn.twmanga.com',
        'twbzmg.com', 'www.twbzmg.com', 'baozimh.com', 'www.baozimh.com',
        'appgb1.baozimh.com', 'appgb1.bzmgapp.com',
        'appgb2.baozimh.com', 'appgb2.bzmgapp.com',
        'appgb3.baozimh.com', 'appgb3.bzmgapp.com'
    ]);
    for (const host of ALLOWED_CHAPTER_HOSTS) {
        assert.equal(isAllowedChapterHost(host), true, host);
        const r = validateTargetUrl('https://' + host + '/comic/chapter/a/b.html');
        assert.equal(r.ok, true, 'worker must allow chapter host ' + host);
    }
    assert.equal(isAllowedChapterHost('app.baozimh.com'), false);
    assert.equal(isAllowedHost('app.baozimh.com'), false);
    assert.equal(isAllowedChapterHost('evil.example'), false);

    assert.equal(STATIC_IMAGE_HOST, 'static-tw.baozimh.com');
    assert.equal(isAllowedHost(STATIC_IMAGE_HOST), true);
    for (const suffix of IMAGE_HOST_SUFFIXES) {
        assert.equal(isAllowedHost('s1.' + suffix), true, suffix);
        assert.equal(isAllowedImageUrl('https://s1.' + suffix + '/a/1.jpg'), true, suffix);
        assert.equal(validateTargetUrl('https://s1.' + suffix + '/a/1.jpg').ok, true, suffix);
    }
});

test('image URL helpers only accept Baozi image CDNs and static mirror', () => {
    assert.equal(isAllowedImageUrl(STATIC + '/scomic/a/1.jpg'), true);
    assert.equal(isAllowedImageUrl('https://s1.baozicdn.com/a/1.jpg'), true);
    assert.equal(isAllowedImageUrl('https://s1.bzcdn.net/a/1.webp'), true);
    assert.equal(isAllowedImageUrl('http://s1.baozicdn.com/a/1.jpg'), true);
    assert.equal(isAllowedImageUrl('https://www.baozimh.com/site/logo.png'), false);
    assert.equal(isAllowedImageUrl('https://static-tw.baozimh.com.evil.example/a.jpg'), false);
    assert.equal(isAllowedImageUrl('https://evilbaozicdn.com/a.jpg'), false);
    assert.equal(isAllowedImageUrl('https://evil.example/a.jpg'), false);
    assert.equal(isAllowedImageUrl('javascript:alert(1)'), false);
    assert.equal(isAllowedImageUrl('not a url'), false);

    assert.equal(convertImageUrl('https://s1.baozicdn.com/scomic/a/1.jpg'), STATIC + '/scomic/a/1.jpg');
    assert.equal(convertImageUrl('https://s1.bzcdn.net/x/2.webp?token=1'), STATIC + '/x/2.webp?token=1');
    assert.equal(convertImageUrl('http://s1.baozicdn.com/a.jpg'), STATIC + '/a.jpg');
    assert.equal(convertImageUrl(STATIC + '/unchanged.jpg'), STATIC + '/unchanged.jpg');
    assert.equal(originalWatermarkedUrl(STATIC + '/scomic/a/1.jpg'), 'https://s1.baozicdn.com/scomic/a/1.jpg');
    assert.equal(originalWatermarkedUrl('https://s1.baozicdn.com/a/1.jpg'), null);
});

test('old /comic/chapter links expand to appgb hosts, original, and mirrors', () => {
    const candidates = convertChapterUrlCandidates('https://www.twmanga.com/comic/chapter/slug-abc/12345.html?foo=1');
    for (const host of BAOZI_APP_HOSTS) {
        assert.ok(candidates.includes('https://' + host + '/baozimhapp/comic/chapter/slug-abc/12345.html?foo=1'), host);
    }
    const expectedAfterApp = [
        'https://www.twmanga.com/comic/chapter/slug-abc/12345.html?foo=1',
        'https://tw.twmanga.com/comic/chapter/slug-abc/12345.html?foo=1',
        'https://cn.twmanga.com/comic/chapter/slug-abc/12345.html?foo=1',
        'https://www.twbzmg.com/comic/chapter/slug-abc/12345.html?foo=1',
        'https://twbzmg.com/comic/chapter/slug-abc/12345.html?foo=1',
        'https://www.baozimh.com/comic/chapter/slug-abc/12345.html?foo=1'
    ];
    assert.deepEqual(candidates, [
        ...BAOZI_APP_HOSTS.map(h => 'https://' + h + '/baozimhapp/comic/chapter/slug-abc/12345.html?foo=1'),
        ...expectedAfterApp
    ]);
    assert.equal(new Set(candidates).size, candidates.length);
    for (const u of candidates) {
        const host = new URL(u).hostname;
        assert.ok(BAOZI_APP_HOSTS.includes(host) || ALLOWED_CHAPTER_HOSTS.includes(host), u);
    }
});

test('candidate builder normalizes scheme, appgb links, mirrors, and rejects unknown hosts', () => {
    let candidates = convertChapterUrlCandidates('www.twmanga.com/comic/chapter/slug/2.html');
    assert.equal(candidates[0], 'https://appgb1.baozimh.com/baozimhapp/comic/chapter/slug/2.html');
    assert.ok(candidates.includes('https://www.twmanga.com/comic/chapter/slug/2.html'));

    candidates = convertChapterUrlCandidates('http://www.twmanga.com/comic/chapter/slug/2.html');
    assert.ok(candidates.every(u => u.startsWith('https://')));

    candidates = convertChapterUrlCandidates('https://appgb1.baozimh.com/baozimhapp/comic/chapter/slug/9.html');
    assert.equal(candidates[0], 'https://appgb1.baozimh.com/baozimhapp/comic/chapter/slug/9.html');
    assert.equal(candidates.length, BAOZI_APP_HOSTS.length);
    assert.ok(candidates.includes('https://appgb2.bzmgapp.com/baozimhapp/comic/chapter/slug/9.html'));
    assert.equal(new Set(candidates).size, candidates.length);

    candidates = convertChapterUrlCandidates('https://tw.twmanga.com/manga/some-title/chapter-5');
    assert.equal(candidates[0], 'https://tw.twmanga.com/manga/some-title/chapter-5');
    assert.ok(candidates.includes('https://cn.twmanga.com/manga/some-title/chapter-5'));
    assert.equal(candidates.length, ALLOWED_CHAPTER_HOSTS.filter(h => !BAOZI_APP_HOSTS.includes(h)).length - 2);

    candidates = convertChapterUrlCandidates('https://app.baozimh.com/comic/chapter/slug/7.html');
    assert.equal(candidates[0], 'https://appgb1.baozimh.com/baozimhapp/comic/chapter/slug/7.html');
    assert.ok(!candidates.some(u => u.includes('app.baozimh.com')));
    assert.ok(candidates.includes('https://www.twmanga.com/comic/chapter/slug/7.html'));

    candidates = convertChapterUrlCandidates('https://evil.example/comic/chapter/slug/1.html');
    assert.deepEqual(candidates, ['https://evil.example/comic/chapter/slug/1.html']);
    assert.deepEqual(convertChapterUrlCandidates('   '), []);
    assert.deepEqual(convertChapterUrlCandidates(''), []);
});

test('data-index and srcset parsers handle messy values', () => {
    assert.equal(parseDataIndex(' 2 '), 2);
    assert.equal(parseDataIndex('10'), 10);
    assert.equal(parseDataIndex('-1'), -1);
    assert.equal(parseDataIndex('02'), 2);
    for (const bad of ['', ' ', '2abc', '1.5', '0x10', null, undefined, '99999999999999999999']) {
        assert.ok(Number.isNaN(parseDataIndex(bad)), String(bad));
    }

    assert.equal(pickFromSrcset('a.jpg 300w, b.jpg 900w, c.jpg 600w'), 'b.jpg');
    assert.equal(pickFromSrcset('a.jpg 1x, b.jpg 2x'), 'b.jpg');
    assert.equal(pickFromSrcset('a.jpg, b.jpg'), 'a.jpg');
    assert.equal(pickFromSrcset('data:image/gif;base64,AAA 1x, real.jpg 1.5x'), 'real.jpg');
    assert.equal(pickFromSrcset(''), '');
});

test('extractImageLinks reads appgb lazy attributes, skips junk, and sorts numerically', () => {
    const html = `<!doctype html><html><body>
      <div class="comic-chapter">
        <img src="data:image/gif;base64,R0lGOD" data-src="https://s1.baozicdn.com/scomic/ch/10.jpg" data-w="800" data-h="1200" data-index=" 3 ">
        <img src="https://s1.baozicdn.com/static/logo.png" data-src="https://s1.baozicdn.com/scomic/ch/1.jpg" data-w="800" data-h="1200" data-index="1">
        <img data-src="https://s1.baozicdn.com/scomic/ch/cover.jpg" data-w="800" data-h="1200" data-index="0">
        <img data-src="https://s1.baozicdn.com/scomic/ch/thumb2.jpg" data-w="800" data-h="1200" data-index="2">
        <img src="data:image/gif;base64,R0lGOD" data-lazy-src="https://s1.baozicdn.com/scomic/ch/2.jpg" data-index="2" data-w="800" data-h="1200">
        <img data-srcset="https://s1.baozicdn.com/scomic/ch/3-300.jpg 300w, https://s1.baozicdn.com/scomic/ch/3.jpg 900w" data-index="2" data-w="800" data-h="1200">
        <img data-src="https://s1.baozicdn.com/scomic/ch/4.jpg" data-index="10" data-w="800" data-h="1200">
        <img data-src="https://s1.baozicdn.com/scomic/ch/small.jpg" data-index="0" data-w="120" data-h="180">
        <img data-src="https://evil.example/ch/5.jpg" data-index="4" data-w="800" data-h="1200">
        <img data-src="https://www.baozimh.com/site/icon.png" data-index="5" data-w="800" data-h="1200">
        <img data-src="https://s1.baozicdn.com/scomic/ch/small-h.jpg" data-index="6" data-w="800" data-h="9500">
        <img data-src="https://s1.baozicdn.com/scomic/ch/1.jpg" data-index="1" data-w="800" data-h="1200">
        <img data-src="javascript:alert(1)" data-w="800" data-h="1200">
      </div>
    </body></html>`;
    assert.deepEqual(extract(html), [
        STATIC + '/scomic/ch/1.jpg',
        STATIC + '/scomic/ch/2.jpg',
        STATIC + '/scomic/ch/3.jpg',
        STATIC + '/scomic/ch/10.jpg',
        STATIC + '/scomic/ch/4.jpg'
    ]);
});

test('extractImageLinks handles twmanga plain src, numeric order, protocol-relative URLs', () => {
    const html = `<div class="chapter-content">
        <img src="https://s1.bzcdn.net/scomic/tw/2.jpg">
        <img src="https://s1.bzcdn.net/scomic/tw/1.jpg">
        <img src="//s1.bzcdn.net/scomic/tw/10.jpg">
        <img src="/site/logo.png">
    </div>`;
    // The relative /site/logo.png resolves to the chapter host, which is not an image CDN.
    assert.deepEqual(extract(html), [
        STATIC + '/scomic/tw/1.jpg',
        STATIC + '/scomic/tw/2.jpg',
        STATIC + '/scomic/tw/10.jpg'
    ]);
});

test('extractImageLinks puts indexed images first, then unindexed by URL number', () => {
    const html = `<div>
        <img src="https://s1.bzcdn.net/p/1.jpg">
        <img src="https://s1.bzcdn.net/p/9.jpg" data-index="5">
        <img src="https://s1.bzcdn.net/p/2.jpg">
        <img src="https://s1.bzcdn.net/p/3.jpg" data-index="abc">
    </div>`;
    assert.deepEqual(extract(html), [
        STATIC + '/p/9.jpg',
        STATIC + '/p/1.jpg',
        STATIC + '/p/2.jpg',
        STATIC + '/p/3.jpg'
    ]);
});

test('normalizeChapterInput validates pasted chapter links', () => {
    assert.deepEqual(normalizeChapterInput(''), { ok: false, code: 'empty' });
    assert.deepEqual(normalizeChapterInput('   '), { ok: false, code: 'empty' });
    assert.deepEqual(normalizeChapterInput('not a url'), { ok: false, code: 'format' });
    assert.deepEqual(normalizeChapterInput('ftp://www.twmanga.com/a'), { ok: false, code: 'format' });
    assert.deepEqual(normalizeChapterInput('https://user:pass@www.twmanga.com/a'), { ok: false, code: 'format' });
    assert.deepEqual(normalizeChapterInput('https://'), { ok: false, code: 'format' });
    assert.deepEqual(normalizeChapterInput('https://evil.example/comic/chapter/a/b.html'), { ok: false, code: 'host', host: 'evil.example' });

    let r = normalizeChapterInput('www.twmanga.com/comic/chapter/a/b.html');
    assert.equal(r.ok, true);
    assert.equal(r.host, 'www.twmanga.com');
    assert.equal(r.url, 'https://www.twmanga.com/comic/chapter/a/b.html');
    r = normalizeChapterInput('https://appgb2.baozimh.com/baozimhapp/comic/chapter/a/b.html');
    assert.equal(r.ok, true);
    r = normalizeChapterInput('https://tw.twmanga.com/manga/x/chapter-5');
    assert.equal(r.ok, true);
    r = normalizeChapterInput('https://app.baozimh.com/comic/chapter/a/b.html');
    assert.equal(r.ok, true);
    r = normalizeChapterInput('HTTP://WWW.TWMANGA.COM/comic/chapter/a/b.html');
    assert.equal(r.ok, true);
    assert.equal(r.host, 'www.twmanga.com');
});

test('friendly error messages cover input, download, and report failures', () => {
    assert.match(describeInputProblem({ code: 'empty' }), /Paste a chapter URL first/);
    assert.match(describeInputProblem({ code: 'host', host: 'evil.example' }), /Domain "evil\.example" is not supported/);
    assert.match(describeInputProblem({ code: 'format' }), /Invalid URL format/);

    assert.match(describeDownloadError({ code: 'PROXY_UNREACHABLE' }), /Could not reach the proxy/);
    assert.match(describeDownloadError({ code: 'CHAPTER_FETCH', message: 'HTTP 403' }), /Failed to fetch the chapter page/);
    assert.match(describeDownloadError({ code: 'NO_IMAGES' }), /No chapter images found/);
    assert.match(describeDownloadError({ code: 'ALL_FAILED' }), /All images failed to download/);
    assert.match(describeDownloadError({ name: 'AbortError' }), /cancelled/);
    assert.match(describeDownloadError(new Error('Request timed out while contacting the proxy')), /Request timed out/);
    assert.match(describeDownloadError(new TypeError('Failed to fetch')), /Could not connect to the proxy/);
    assert.match(describeDownloadError(new Error('weird')), /Something went wrong while downloading/);

    assert.match(describeReportError({ code: 'TIMEOUT' }), /Sending the report timed out/);
    assert.match(describeReportError({ status: 429 }), /Too many reports/);
    assert.match(describeReportError({ status: 403 }), /Report rejected/);
    assert.match(describeReportError({ status: 503 }), /temporarily unavailable/);
    assert.match(describeReportError({ status: 413 }), /Report is too long/i);
    assert.match(describeReportError({ status: 400 }), /Invalid report/);
    assert.match(describeReportError({ status: 502 }), /server returned 502/);
    assert.match(describeReportError(new TypeError('Failed to fetch')), /Check your internet connection/);
});

test('extractImageLinks falls back to raw URL regex when no usable <img> exists', () => {
    const html = `<script>window.__DATA__ = "https://s1.bzcdn.net/js/3.jpg?x=1&amp;y=2 https://evil.example/a.jpg https://s1.bzcdn.net/js/thumb.jpg https://s1.baozicdn.com/js/1.jpg";</script>`;
    assert.deepEqual(extract(html), [
        STATIC + '/js/1.jpg',
        STATIC + '/js/3.jpg?x=1&y=2'
    ]);
    assert.deepEqual(extract('<html><body>no images here</body></html>'), []);
});

test('index.html provides every element id used by app.js and avoids duplicate ids', () => {
    const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    const app = readFileSync(new URL('../public/assets/app.js', import.meta.url), 'utf8');
    const dom = new JSDOM(html);
    try {
        const ids = new Set();
        const duplicates = new Set();
        dom.window.document.querySelectorAll('[id]').forEach((el) => {
            if (ids.has(el.id)) duplicates.add(el.id);
            ids.add(el.id);
        });
        assert.deepEqual([...duplicates], []);
        const used = new Set([...app.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
        assert.ok(used.size > 20);
        for (const id of used) assert.ok(ids.has(id), 'missing element id in index.html: ' + id);
        assert.doesNotMatch(html, /corsproxy\.saputroagusdwi0/);
        assert.doesNotMatch(app, /corsproxy\.saputroagusdwi0/);
        assert.match(html, /<script type="module" src="assets\/app\.js"><\/script>/);
    } finally {
        dom.window.close();
    }
});

test('service worker precache entries point to existing files', () => {
    const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
    const block = sw.match(/PRECACHE_ASSETS\s*=\s*\[([\s\S]*?)\]/);
    assert.ok(block, 'PRECACHE_ASSETS missing');
    const urls = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.ok(urls.includes('/assets/core.js'), 'core.js must be precached');
    for (const u of urls) {
        if (u === '/' || /^https:\/\//.test(u)) continue;
        const rel = u.replace(/^\//, '');
        assert.ok(existsSync(new URL('../public/' + rel, import.meta.url)), 'precached file missing: ' + rel);
    }
});

test('formatThresholdValue keeps two decimals for the settings select', () => {
    assert.equal(formatThresholdValue(0.5), '0.50');
    assert.equal(formatThresholdValue(0.58), '0.58');
    assert.equal(formatThresholdValue(0.7), '0.70');
    assert.equal(formatThresholdValue('0.50'), '0.50');
    assert.equal(formatThresholdValue(NaN), '0.58');
    assert.equal(formatThresholdValue(undefined), '0.58');
});

test('isBannerMatch disables the weak text override only at strict 0.70', () => {
    const weakText = { score: 0.42, grayScore: 0.30, edgeScore: 0.05, darkScore: 0.50, maskScore: 0.50, widthDiff: 0.1 };
    assert.equal(isBannerMatch(weakText, 0.50), true);
    assert.equal(isBannerMatch(weakText, 0.58), true);
    assert.equal(isBannerMatch(weakText, 0.70), false);

    const normal = { score: 0.72, grayScore: 0.42, edgeScore: 0.2, darkScore: 0.1, maskScore: 0.5, widthDiff: 0.1 };
    assert.equal(isBannerMatch(normal, 0.70), true);
    assert.equal(isBannerMatch({ ...normal, score: 0.62 }, 0.70), false);
    assert.equal(isBannerMatch({ ...normal, score: 0.62 }, 0.58), true);
    assert.equal(isBannerMatch({ ...normal, widthDiff: 0.6 }, 0.58), false);
    assert.equal(isBannerMatch({ ...normal, grayScore: 0.1, edgeScore: 0.05, darkScore: 0.1 }, 0.58), false);

    const veryHigh = { score: 0.4, grayScore: 0.5, edgeScore: 0.1, darkScore: 0.1, maskScore: 0.95, widthDiff: 0.1 };
    assert.equal(isBannerMatch(veryHigh, 0.70), true);
    assert.equal(isBannerMatch({ ...veryHigh, maskScore: 0.9 }, 0.58), false);
});

test('planBannerCrops avoids cropping pages down to almost nothing', () => {
    const top = (score, cropHeight = 200) => ({ isBanner: true, score, cropHeight });
    const bot = (score, cropHeight = 200) => ({ isBanner: true, score, cropHeight });
    assert.deepEqual(planBannerCrops(1600, top(0.8), bot(0.7)), { cutTop: 200, cutBot: 200 });
    assert.deepEqual(planBannerCrops(400, top(0.9), bot(0.8)), { cutTop: 200, cutBot: 0 });
    assert.deepEqual(planBannerCrops(400, top(0.6), bot(0.8)), { cutTop: 0, cutBot: 200 });
    assert.deepEqual(planBannerCrops(400, top(0.6), top(0.6)), { cutTop: 200, cutBot: 0 });
    assert.deepEqual(planBannerCrops(300, top(0.9, 200), bot(0, 0)), { cutTop: 0, cutBot: 0 });
    assert.deepEqual(planBannerCrops(251, top(0.9), bot(0.9)), { cutTop: 0, cutBot: 0 });
    assert.deepEqual(planBannerCrops(700, top(0.8), bot(0.8)), { cutTop: 200, cutBot: 200 });
    assert.deepEqual(planBannerCrops(600, top(0.8), bot(0.8)), { cutTop: 200, cutBot: 0 });
    assert.deepEqual(planBannerCrops(390, top(0.9, 200), bot(0.5, 120)), { cutTop: 0, cutBot: 120 });
    assert.deepEqual(planBannerCrops(500, { isBanner: false, score: 0 }, bot(0.8)), { cutTop: 0, cutBot: 200 });
    assert.deepEqual(planBannerCrops(1000, top(0.8, 120), bot(0.8, 150)), { cutTop: 120, cutBot: 150 });
    assert.deepEqual(planBannerCrops(1000, undefined, undefined), { cutTop: 0, cutBot: 0 });
});

test('sniffImageType detects JPEG, PNG, GIF, WebP, and AVIF magic bytes', () => {
    const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p));
    assert.equal(sniffImageType(bytes([0xFF, 0xD8, 0xFF, 0xE0], 'JFIF')), 'jpg');
    assert.equal(sniffImageType(bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 'IHDR')), 'png');
    assert.equal(sniffImageType(bytes('GIF89a', [1, 0, 1, 0])), 'gif');
    assert.equal(sniffImageType(bytes('GIF87a', [1, 0, 1, 0])), 'gif');
    assert.equal(sniffImageType(bytes('RIFF', [0x24, 0, 0, 0], 'WEBPVP8 ')), 'webp');
    const ftyp = (major, ...compat) => {
        const size = 16 + compat.length * 4;
        return bytes([0, 0, 0, size], 'ftyp', major, [0, 0, 0, 0], ...compat);
    };
    assert.equal(sniffImageType(ftyp('avif', 'mif1', 'miaf')), 'avif');
    assert.equal(sniffImageType(ftyp('mif1', 'avif')), 'avif');
    assert.equal(sniffImageType(ftyp('avis')), 'avif');
    assert.equal(sniffImageType(ftyp('isom', 'iso2', 'mp41')), '');
    assert.equal(sniffImageType(new Uint8Array()), '');
    assert.equal(sniffImageType(bytes([1, 2, 3])), '');
    assert.equal(sniffImageType(Buffer.from([0xFF, 0xD8, 0xFF, 0xE1, 0, 0])), 'jpg');
});

test('mapWithConcurrency bounds concurrency and waits for all runners before rejecting', async () => {
    const delays = [30, 5, 30, 30, 30];
    let active = 0, peak = 0;
    const seen = [];
    const out = await mapWithConcurrency(delays, 2, async (ms, i) => {
        active++; peak = Math.max(peak, active); seen.push(i);
        await new Promise((r) => setTimeout(r, ms));
        active--;
        return i;
    });
    assert.ok(peak <= 2, 'peak concurrency ' + peak);
    assert.deepEqual(seen.sort(), [0, 1, 2, 3, 4]);
    assert.equal(active, 0);

    const processed = [];
    let live = 0;
    await assert.rejects(
        mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item, idx) => {
            live++; processed.push(idx);
            try {
                await new Promise((r) => setTimeout(r, idx === 1 ? 5 : 25));
                if (item === 1) throw new Error('boom ' + idx);
            } finally { live--; }
        }),
        /boom 1/
    );
    assert.deepEqual(processed, [0, 1]);
    assert.equal(live, 0);

    let calls = 0;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        mapWithConcurrency([1, 2, 3], 2, async () => { calls++; }, controller.signal),
        (err) => err.name === 'AbortError'
    );
    assert.deepEqual(await mapWithConcurrency([], 3, async () => { calls++; }), undefined);
    assert.equal(calls, 0);

    const mid = new AbortController();
    let started = 0, liveMid = 0;
    const p = mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (item) => {
        started++; liveMid++;
        try {
            await new Promise((resolve, reject) => {
                const t = setTimeout(resolve, 20);
                mid.signal.addEventListener('abort', () => { clearTimeout(t); const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
            });
        } finally { liveMid--; }
    }, mid.signal);
    setTimeout(() => mid.abort(), 5);
    await assert.rejects(p, (err) => err.name === 'AbortError');
    assert.equal(liveMid, 0);
    assert.ok(started <= 2, 'started ' + started);
});
