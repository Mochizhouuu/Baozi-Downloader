import test, { after as afterAll } from 'node:test';
import assert from 'node:assert/strict';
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
    originalWatermarkedUrl,
    parseDataIndex,
    pickFromSrcset,
    extractImageLinks
} from '../assets/core.js';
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

test('extractImageLinks falls back to raw URL regex when no usable <img> exists', () => {
    const html = `<script>window.__DATA__ = "https://s1.bzcdn.net/js/3.jpg?x=1&amp;y=2 https://evil.example/a.jpg https://s1.bzcdn.net/js/thumb.jpg https://s1.baozicdn.com/js/1.jpg";</script>`;
    assert.deepEqual(extract(html), [
        STATIC + '/js/1.jpg',
        STATIC + '/js/3.jpg?x=1&y=2'
    ]);
    assert.deepEqual(extract('<html><body>no images here</body></html>'), []);
});
