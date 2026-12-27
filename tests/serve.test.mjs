import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createStaticServer, parseHeadersFile, headersForPath } from '../scripts/serve-site.mjs';

function request(port, method, path) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

test('_headers matching applies CSP only to HTML and security headers to all paths', () => {
    const blocks = parseHeadersFile([
        '/*',
        '  X-Content-Type-Options: nosniff',
        '/',
        '  Content-Security-Policy: default-src \'self\'',
        '/index.html',
        '  Content-Security-Policy: default-src \'self\'',
        '/sw.js',
        '  Cache-Control: no-cache'
    ].join('\n'));
    const root = headersForPath(blocks, '/');
    assert.ok(root.some((h) => h.name === 'X-Content-Type-Options' && h.value === 'nosniff'));
    assert.ok(root.some((h) => h.name === 'Content-Security-Policy' && h.value === "default-src 'self'"));
    assert.equal(headersForPath(blocks, '/index.html').filter((h) => h.name === 'Content-Security-Policy').length, 1);
    assert.equal(headersForPath(blocks, '/sw.js').some((h) => h.name === 'Content-Security-Policy'), false);
    assert.ok(headersForPath(blocks, '/assets/app.js').some((h) => h.name === 'X-Content-Type-Options'));
    assert.equal(headersForPath(blocks, '/assets/app.js').some((h) => h.name === 'Content-Security-Policy'), false);
});

test('server statis lokal menyajikan header Netlify-like, menolak traversal dan method asing', async () => {
    const server = createStaticServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        const home = await request(port, 'GET', '/');
        assert.equal(home.status, 200);
        assert.match(home.headers['content-type'], /^text\/html/);
        assert.match(home.headers['content-security-policy'], /default-src 'self'/);
        assert.equal(home.headers['content-security-policy-report-only'], undefined);
        assert.equal(home.headers['x-content-type-options'], 'nosniff');
        assert.equal(home.headers['x-frame-options'], 'DENY');
        assert.equal(home.headers['cache-control'], 'no-cache');
        assert.match(home.body, /Baozi Downloader/);

        const sw = await request(port, 'GET', '/sw.js');
        assert.equal(sw.status, 200);
        assert.equal(sw.headers['content-security-policy'], undefined);
        assert.equal(sw.headers['cache-control'], 'no-cache');

        const asset = await request(port, 'GET', '/assets/core.js');
        assert.equal(asset.status, 200);
        assert.match(asset.headers['content-type'], /^text\/javascript/);
        assert.equal(asset.headers['x-content-type-options'], 'nosniff');
        assert.equal(asset.headers['content-security-policy'], undefined);

        const traversal = await request(port, 'GET', '/..%2f..%2fpackage.json');
        assert.equal(traversal.status, 404);

        const head = await request(port, 'HEAD', '/');
        assert.equal(head.status, 200);
        assert.equal(head.body, '');

        const post = await request(port, 'POST', '/');
        assert.equal(post.status, 405);
        assert.equal(post.headers.allow, 'GET, HEAD');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
