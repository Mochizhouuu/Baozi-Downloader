#!/usr/bin/env node
/* Minimal static server for local development and Playwright smoke tests.
 * Serves public/ and applies public/_headers with Netlify-like path matching,
 * so the enforced CSP is exercised by the browser tests too. Zero dependencies. */
import http from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = fileURLToPath(new URL('../public/', import.meta.url));

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8'
};

export function parseHeadersFile(text) {
    const blocks = [];
    let current = null;
    for (const raw of String(text || '').split(/\r?\n/)) {
        if (!raw.trim() || raw.trim().startsWith('#')) continue;
        if (/^\s/.test(raw)) {
            const idx = raw.indexOf(':');
            if (!current || idx < 0) continue;
            current.headers.push([raw.slice(0, idx).trim(), raw.slice(idx + 1).trim()]);
        } else {
            current = { pattern: raw.trim(), headers: [] };
            blocks.push(current);
        }
    }
    return blocks;
}

function matchesPattern(pattern, pathname) {
    if (pattern === '/*') return true;
    if (pattern.endsWith('/*')) return pathname.startsWith(pattern.slice(0, -1));
    return pathname === pattern;
}

export function headersForPath(blocks, pathname) {
    const merged = new Map();
    for (const block of blocks) {
        if (!matchesPattern(block.pattern, pathname)) continue;
        for (const [name, value] of block.headers) merged.set(name.toLowerCase(), { name, value });
    }
    return [...merged.values()];
}

function safePath(root, requestPath) {
    let pathname;
    try { pathname = decodeURIComponent(requestPath); } catch (e) { return null; }
    if (pathname.includes('\0')) return null;
    if (pathname.endsWith('/')) pathname += 'index.html';
    const rel = pathname.replace(/^\/+/, '');
    const full = path.resolve(root, rel);
    const rootWithSep = path.resolve(root) + path.sep;
    if (full !== path.resolve(root) && !full.startsWith(rootWithSep)) return null;
    return full;
}

export function createStaticServer(options = {}) {
    const root = options.root || DEFAULT_ROOT;
    const headersPath = path.join(root, '_headers');
    const blocks = existsSync(headersPath) ? parseHeadersFile(readFileSync(headersPath, 'utf8')) : [];
    return http.createServer((req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
            res.end('Method Not Allowed');
            return;
        }
        let pathname;
        try {
            pathname = new URL(req.url, 'http://localhost').pathname;
        } catch (e) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Bad Request');
            return;
        }
        const filePath = safePath(root, pathname);
        if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not Found');
            return;
        }
        const headers = {};
        for (const { name, value } of headersForPath(blocks, pathname)) headers[name] = value;
        headers['Content-Type'] = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
        headers['Content-Length'] = String(statSync(filePath).size);
        res.writeHead(200, headers);
        if (req.method === 'HEAD') { res.end(); return; }
        createReadStream(filePath).pipe(res);
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = Number(process.env.PORT || 4173);
    const host = process.env.HOST || '127.0.0.1';
    createStaticServer().listen(port, host, () => {
        console.log('Baozi Downloader static server: http://' + host + ':' + port + '/');
    });
}
