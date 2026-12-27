import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const repo = (rel) => new URL('../' + rel, import.meta.url);

test('netlify publishes public/ so worker, tests, and node_modules are never served', () => {
    const toml = readFileSync(repo('netlify.toml'), 'utf8');
    assert.match(toml, /^\s*\[build\]\s*$/m);
    assert.match(toml, /^\s*publish\s*=\s*"public"\s*$/m);
    assert.doesNotMatch(toml, /command\s*=/, 'static site should not need a build command');
    for (const hidden of ['worker/index.js', 'wrangler.toml', 'package.json', 'tests/core.test.mjs', 'netlify.toml', 'README.md']) {
        assert.equal(existsSync(repo('public/' + hidden)), false, hidden + ' must not live under public/');
    }
});

test('required web files live under public/ and duplicates are gone', () => {
    for (const f of [
        'public/index.html', 'public/manifest.json', 'public/sw.js', 'public/_headers',
        'public/googlef2130b976c45bc1e.html', 'public/assets/app.js', 'public/assets/core.js',
        'public/assets/styles.css', 'public/assets/tokens.css', 'public/opencv/opencv.js',
        'public/banners/banner_690.jpg', 'public/banners/banner_800.jpg',
        'public/banners/banner_1280.jpg', 'public/banners/banner_2000.jpg',
        'public/assets/favicon.ico', 'public/assets/favicon-16x16.png',
        'public/assets/favicon-32x32.png', 'public/assets/apple-touch-icon.png',
        'public/assets/android-chrome-192x192.png', 'public/assets/android-chrome-512x512.png'
    ]) {
        assert.equal(existsSync(repo(f)), true, 'missing ' + f);
    }
    for (const gone of [
        'index.html', 'sw.js', 'assets', 'banners', 'opencv', 'opencv.js',
        'public/assets/banners', 'public/assets/favicon'
    ]) {
        assert.equal(existsSync(repo(gone)), false, gone + ' should have been moved or removed');
    }
});

test('manifest and _headers are self-consistent inside public/', () => {
    const manifest = JSON.parse(readFileSync(repo('public/manifest.json'), 'utf8'));
    for (const icon of manifest.icons) {
        assert.equal(existsSync(repo('public/' + icon.src)), true, 'manifest icon missing: ' + icon.src);
    }
    const headers = readFileSync(repo('public/_headers'), 'utf8');
    assert.match(headers, /^\/sw\.js$/m);
    assert.match(headers, /^\/index\.html$/m);
    assert.doesNotMatch(headers, /saputroagusdwi0/, 'retired Proxy 2 must not be allowlisted');
});

test('OG image asset is a valid 1200x630 PNG and referenced by the metas', () => {
    const fs = readFileSync(repo('public/og.png'));
    const sig = fs.subarray(0, 8).toString('hex');
    assert.equal(sig, '89504e470d0a1a0a', 'og.png must be a PNG');
    const width = fs.readUInt32BE(16);
    const height = fs.readUInt32BE(20);
    assert.equal(width, 1200);
    assert.equal(height, 630);
    const html = readFileSync(repo('public/index.html'), 'utf8');
    assert.match(html, /<meta property="og:image" content="https:\/\/baozidownloader\.my\.id\/og\.png" \/>/);
    assert.match(html, /<meta name="twitter:image" content="https:\/\/baozidownloader\.my\.id\/og\.png" \/>/);
    assert.doesNotMatch(html, /i\.ibb\.co/, 'external ibb.co OG image must be gone');
    assert.match(html, /Baozi Downloader V5/);
    assert.doesNotMatch(html, /Baozi Downloader V4/);
});

test('OpenCV loader tries the local 4.14.0 bundle before CDN fallbacks', () => {
    const app = readFileSync(repo('public/assets/app.js'), 'utf8');
    const block = app.match(/function opencvSources\(\)[\s\S]*?\n    \}/);
    assert.ok(block, 'opencvSources() missing');
    assert.match(block[0], /'opencv\/opencv\.js'/);
    assert.match(block[0], /https:\/\/docs\.opencv\.org\/4\.14\.0\/opencv\.js/);
    assert.ok(block[0].indexOf('4.14.0') < block[0].indexOf('4.8.0'), '4.14.0 must be the primary CDN fallback');
    assert.ok(readFileSync(repo('public/opencv/opencv.js'), 'utf8').length > 10_000_000, 'vendored OpenCV.js looks truncated');
});
