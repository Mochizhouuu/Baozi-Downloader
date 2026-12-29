// Cloudflare Worker for Baozi Downloader: allowlisted CORS proxy + /report endpoint.
//
// Deployment notes:
//  - ES module worker: `export default { fetch(request, env) }`.
//  - `DISCORD_WEBHOOK_URL` is an environment secret (Worker secret), never a literal.
//  - Optional rate-limit bindings: `PROXY_RATE_LIMITER` and `REPORT_RATE_LIMITER`
//    (declared in wrangler.toml). Without them the worker still runs, but without
//    per-IP rate limiting; add the bindings in the Cloudflare dashboard if you
//    deploy by pasting the file.
//  - Redirects are re-validated on every hop: HTTPS only, default port, allowed host.
//
// Two request kinds are distinguished:
//  - chapter HTML (Baozi/TWManga hosts + appgb hosts): app headers + generic app Referer
//  - raw image bytes (image CDN hosts): browser-style headers + explicit ?referer=,
//    never the app credentials. Client Cookie/Authorization headers are never forwarded.

const PRODUCTION_ORIGINS = ['https://baozidownloader.my.id'];
const LOCAL_DEV_ORIGINS = [
  'http://localhost:8000',
  'http://127.0.0.1:8000',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
];

// Chapter HTML hosts. Baozi rotates appgb subdomains, handled separately.
const HTML_HOSTS = new Set([
  'twmanga.com', 'www.twmanga.com', 'tw.twmanga.com', 'cn.twmanga.com',
  'twbzmg.com', 'www.twbzmg.com',
  'baozimh.com', 'www.baozimh.com'
]);
const APPGB_HOST_PATTERN = /^appgb\d*\.(?:baozimh\.com|bzmgapp\.com)$/;
// app.baozimh.com now sits behind a Cloudflare challenge; do not advertise it.
const RETIRED_HOSTS = new Set(['app.baozimh.com']);
// static-tw.baozimh.com is the image mirror the frontend rewrites CDN URLs to.
const IMAGE_HOSTS = new Set(['static-tw.baozimh.com']);
const IMAGE_CDN_SUFFIXES = ['baozicdn.com', 'bzcdn.net'];

const MAX_FETCH_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15000;
const MIN_IMAGE_BYTES = 1024;
const REPORT_BODY_LIMIT = 8 * 1024;
const DISCORD_TIMEOUT_MS = 8000;

// App credentials are origin-specific. They must be dropped when a redirect
// crosses to another origin so they are never leaked to a third-party host.
const ORIGIN_SPECIFIC_HEADERS = [
  'origin', 'referer', 'app-id', 'device-code', 'device-id',
  'app-version', 'user-agent', 'cookie', 'authorization', 'proxy-authorization'
];

// Upstream response headers that are safe and useful to pass through to the
// browser. Everything else (Set-Cookie, CORS, connection, encoding, etc.) is
// dropped and only the headers below are rebuilt by the worker.
const PASS_THROUGH_RESPONSE_HEADERS = [
  'content-type', 'cache-control', 'etag', 'last-modified', 'expires', 'content-language'
];

export function getAllowedOrigins(env = {}) {
  const origins = PRODUCTION_ORIGINS.slice();
  if (env && String(env.ALLOW_LOCAL_DEV || '').toLowerCase() === 'true') {
    origins.push(...LOCAL_DEV_ORIGINS);
  }
  return origins;
}

export function isImageCdnHost(hostname) {
  const h = String(hostname).toLowerCase();
  if (HTML_HOSTS.has(h) || APPGB_HOST_PATTERN.test(h) || RETIRED_HOSTS.has(h)) return false;
  return IMAGE_HOSTS.has(h) || IMAGE_CDN_SUFFIXES.some(suffix => h === suffix || h.endsWith('.' + suffix));
}

export function isAllowedHost(hostname) {
  const h = String(hostname).toLowerCase();
  if (RETIRED_HOSTS.has(h)) return false;
  return HTML_HOSTS.has(h) || APPGB_HOST_PATTERN.test(h) || isImageCdnHost(h);
}

export function isAllowedReferer(value, env = {}) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const u = new URL(value);
    if (getAllowedOrigins(env).includes(u.origin)) return true;
    if (u.protocol !== 'https:') return false;
    return isAllowedHost(u.hostname);
  } catch (_) {
    return false;
  }
}

export function corsHeadersFor(request, methods, env = {}) {
  const headers = {
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  const origin = request.headers.get('Origin');
  if (origin && getAllowedOrigins(env).includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(request, env, body, status, methods, extraHeaders) {
  const headers = corsHeadersFor(request, methods, env);
  headers['Content-Type'] = 'application/json; charset=utf-8';
  headers['X-Content-Type-Options'] = 'nosniff';
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) headers[name] = value;
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function preflightResponse(request, env, methods) {
  const headers = corsHeadersFor(request, methods, env);
  headers['X-Content-Type-Options'] = 'nosniff';
  return new Response(null, { status: 204, headers });
}

// Validate a target URL and host. Used for the initial URL and every redirect hop.
export function validateTargetUrl(value) {
  let target;
  try {
    target = value instanceof URL ? value : new URL(String(value));
  } catch (_) {
    return { ok: false, status: 400, error: 'Invalid url parameter' };
  }
  if (target.protocol !== 'https:') {
    return { ok: false, status: 400, error: 'Only HTTPS targets allowed' };
  }
  if (target.username || target.password) {
    return { ok: false, status: 400, error: 'URL credentials are not allowed' };
  }
  if (target.port && target.port !== '443') {
    return { ok: false, status: 400, error: 'Only the default HTTPS port (443) is allowed' };
  }
  const hostname = target.hostname.toLowerCase();
  if (!isAllowedHost(hostname)) {
    return { ok: false, status: 403, error: 'Host not allowed', hostname };
  }
  return { ok: true, url: target };
}

function abortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted', 'AbortError');
  }
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

// Read a response body while enforcing both a byte cap and an abort signal.
// The timeout therefore covers body streaming, not only response headers.
async function readBodyLimited(response, maxBytes, signal) {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let onAbort = null;
  let rejectAbort = null;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  abortPromise.catch(() => {});
  if (signal) {
    onAbort = () => {
      // Reject first: cancelling the reader can resolve a pending read with
      // { done: true } before the abort rejection settles the race.
      rejectAbort(abortError());
      try { reader.cancel().catch(() => {}); } catch (_) {}
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (signal && signal.aborted) throw abortError();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        try { reader.cancel().catch(() => {}); } catch (_) {}
        const err = new Error(`Response too large (exceeded ${maxBytes} bytes)`);
        err.code = 'TOO_LARGE';
        throw err;
      }
      chunks.push(chunk);
    }
  } catch (err) {
    try { reader.cancel().catch(() => {}); } catch (_) {}
    throw err;
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch (_) {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// fetch() with manual redirects, an overall timeout covering headers + body, and
// a streaming byte cap. Every redirect hop must stay HTTPS on port 443 and on
// an allowlisted host. The body is buffered (max 25 MB) so the timer stays armed
// until the full upstream response has arrived.
export async function safeFetch(url, options = {}) {
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_FETCH_BYTES;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const headers = new Headers(options.headers || {});
  let currentUrl = String(url);
  let currentMethod = options.method || 'GET';
  let currentBody = options.body;
  const originalOrigin = new URL(currentUrl).origin;
  const timeoutError = () => new Error(`Upstream timed out after ${timeoutMs}ms`);

  try {
    for (let i = 0; i <= maxRedirects; i++) {
      let res;
      try {
        res = await fetch(currentUrl, {
          method: currentMethod,
          headers,
          body: currentBody,
          redirect: 'manual',
          signal: controller.signal
        });
      } catch (err) {
        if (timedOut) throw timeoutError();
        throw err;
      }

      const isRedirect = res.status >= 300 && res.status < 400;
      if (!isRedirect) {
        let body;
        if (currentMethod === 'HEAD') {
          if (res.body) { try { await res.body.cancel(); } catch (_) {} }
          body = new Uint8Array(0);
        } else {
          try {
            body = await readBodyLimited(res, maxBytes, controller.signal);
          } catch (err) {
            if (timedOut) throw timeoutError();
            throw err;
          }
        }
        return { status: res.status, statusText: res.statusText, headers: res.headers, body };
      }

      const location = res.headers.get('location');
      if (res.body) { try { await res.body.cancel(); } catch (_) {} }
      if (!location) {
        // Redirect status without a Location header: return an empty final response.
        return { status: res.status, statusText: res.statusText, headers: res.headers, body: new Uint8Array(0) };
      }

      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch (_) {
        throw new Error('Invalid redirect Location');
      }
      const valid = validateTargetUrl(nextUrl);
      if (!valid.ok) {
        throw new Error(`Redirect blocked: ${valid.error}${valid.hostname ? ` (${valid.hostname})` : ''}`);
      }

      if (res.status === 303 ||
          ((res.status === 301 || res.status === 302) && !['GET', 'HEAD'].includes(currentMethod))) {
        currentMethod = 'GET';
        currentBody = undefined;
        headers.delete('content-type');
      }
      // 307/308 keep the original method and body.

      if (nextUrl.origin !== originalOrigin) {
        for (const h of ORIGIN_SPECIFIC_HEADERS) headers.delete(h);
      }
      currentUrl = nextUrl.toString();
    }
    throw new Error('Too many redirects');
  } finally {
    clearTimeout(timer);
  }
}

export function buildRequestHeaders(targetUrl, referer, isImageRequest, env = {}) {
  const target = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  if (isImageRequest) {
    // Raw image bytes: mimic the browser image request, not the app API call.
    const safeReferer = isAllowedReferer(referer, env) ? referer : target.origin + '/';
    let origin;
    try { origin = new URL(safeReferer).origin; } catch (_) { origin = target.origin; }
    return new Headers({
      'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36',
      'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Referer': safeReferer,
      'Origin': origin
    });
  }

  // Chapter HTML from the rotating appgb hosts needs the Android app headers.
  // Referer stays generic so it keeps working as the subdomain number rotates.
  return new Headers({
    'Referer': 'https://appgb.baozimh.com/',
    'app-id': 'cn.sts.xiaoyun.ordermeals',
    'device-code': '6ca052067aa9833084daaa6ffeba0913',
    'device-id': 'RKQ1.201217.002',
    'user-agent': 'baozimh_android/1.0.31/gb/adset',
    'app-version': '1.0.31'
  });
}

function buildClientResponseHeaders(upstreamHeaders, corsHeaders) {
  const headers = new Headers();
  for (const name of PASS_THROUGH_RESPONSE_HEADERS) {
    const value = upstreamHeaders.get(name);
    if (value) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(corsHeaders)) headers.set(name, value);
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function upstreamErrorDetail(bytes, contentType) {
  try {
    const text = new TextDecoder().decode(bytes.subarray(0, 4096));
    if (/application\/json/i.test(contentType)) {
      try {
        const parsed = JSON.parse(text);
        const detail = parsed && (parsed.error || parsed.detail);
        if (detail) return String(detail).slice(0, 160);
      } catch (_) {}
    }
    return text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || 'Upstream error';
  } catch (_) {
    return 'Upstream error';
  }
}

export async function enforceRateLimit(env, bindingName, keyPrefix, request) {
  const limiter = env && env[bindingName];
  if (!limiter || typeof limiter.limit !== 'function') {
    return { allowed: true, configured: false };
  }
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  try {
    const result = await limiter.limit({ key: `${keyPrefix}:${ip}` });
    return { allowed: !result || result.success !== false, configured: true };
  } catch (err) {
    console.log(JSON.stringify({
      ts: Date.now(),
      event: 'ratelimit_error',
      binding: bindingName,
      error: String((err && err.message) || err)
    }));
    return { allowed: true, configured: true };
  }
}

async function handleProxy(request, env, options) {
  const method = request.method;
  const methods = 'GET, HEAD, OPTIONS';
  if (method !== 'GET' && method !== 'HEAD') {
    return jsonResponse(request, env, { error: 'Method not allowed' }, 405, methods, { Allow: methods });
  }

  const limit = await enforceRateLimit(env, 'PROXY_RATE_LIMITER', 'proxy', request);
  if (!limit.allowed) {
    return jsonResponse(request, env, { error: 'Too many requests' }, 429, methods, { 'Retry-After': '60' });
  }

  const requestUrl = new URL(request.url);
  const targetParam = requestUrl.searchParams.get('url');
  if (!targetParam) {
    return jsonResponse(request, env, { error: 'Missing url parameter' }, 400, methods);
  }
  const target = validateTargetUrl(targetParam);
  if (!target.ok) {
    const body = { error: target.error };
    if (target.hostname) body.hostname = target.hostname;
    return jsonResponse(request, env, body, target.status, methods);
  }
  const targetUrlObj = target.url;

  const referer = requestUrl.searchParams.get('referer') || '';
  const imageHost = isImageCdnHost(targetUrlObj.hostname);
  const isImageRequest = imageHost || requestUrl.searchParams.get('kind') === 'image';

  // Keep the CDN from leaking junk: obvious cover/logo/placeholder paths are
  // rejected up-front, and an image that actually comes back smaller than 1 KB
  // (a placeholder or cropped logo) is dropped too.
  if (isImageRequest) {
    let decodedPath = targetUrlObj.pathname;
    try { decodedPath = decodeURIComponent(decodedPath); } catch (_) {}
    // Covers dari endpoint /search & /series hidup di mirror resmi Baozi
    // (static-tw.baozimh.com) di bawah /cover/ — path itu legit di sana;
    // CDN lain tetap dijaga dari junk path.
    const junkyPath = /(^|\/)(logo|icon|thumb|placeholder|ad-|banner)(\/|$)/i.test(decodedPath)
      || (/(^|\/)cover(\/|$)/i.test(decodedPath) && targetUrlObj.hostname !== 'static-tw.baozimh.com');
    if (junkyPath) {
      return jsonResponse(request, env, {
        error: 'Rejected asset path',
        pathname: targetUrlObj.pathname
      }, 400, methods);
    }
  }

  const headers = buildRequestHeaders(targetUrlObj, referer, isImageRequest, env);
  let upstream;
  try {
    upstream = await safeFetch(targetUrlObj.toString(), {
      method,
      headers,
      maxRedirects: 5,
      timeoutMs: options.timeoutMs ?? FETCH_TIMEOUT_MS,
      maxBytes: options.maxBytes ?? MAX_FETCH_BYTES
    });
  } catch (err) {
    console.log(JSON.stringify({
      ts: Date.now(),
      kind: isImageRequest ? 'image' : 'html',
      target: targetUrlObj.hostname,
      error: String((err && err.message) || err)
    }));
    return jsonResponse(request, env, { error: 'Proxy error', detail: err.message }, 502, methods);
  }

  const upstreamType = upstream.headers.get('content-type') || '';
  const status = upstream.status;

  if (isImageRequest) {
    if (status < 200 || status >= 300) {
      const detail = upstreamErrorDetail(upstream.body, upstreamType);
      return jsonResponse(request, env, {
        error: 'Image fetch failed', detail, hostname: targetUrlObj.hostname
      }, 502, methods);
    }
    if (upstreamType && !/^image\//i.test(upstreamType) && !/octet-stream/i.test(upstreamType)) {
      return jsonResponse(request, env, {
        error: 'Upstream did not return an image', contentType: upstreamType, hostname: targetUrlObj.hostname
      }, 415, methods);
    }
    if (method !== 'HEAD' && upstream.body.byteLength < MIN_IMAGE_BYTES) {
      return jsonResponse(request, env, {
        error: 'Image too small to be a chapter page', bytes: upstream.body.byteLength, hostname: targetUrlObj.hostname
      }, 418, methods);
    }
  }

  console.log(JSON.stringify({
    ts: Date.now(),
    kind: isImageRequest ? 'image' : 'html',
    method,
    target: targetUrlObj.hostname,
    status
  }));

  const responseHeaders = buildClientResponseHeaders(
    upstream.headers,
    corsHeadersFor(request, methods, env)
  );
  return new Response(method === 'HEAD' ? null : upstream.body, {
    status,
    headers: responseHeaders
  });
}

// ============================================================
// SEARCH + SERIES: halaman publik www.twmanga.com (tanpa kredensial
// app), di-fetch server-side dengan header browser, diparse di sini,
// dan dikembalikan sebagai JSON supaya frontend tidak perlu mem-parse
// markup. Pola regex mengikuti markup yang terverifikasi (Des 2026):
// hasil pencarian = <a class="comics-card__poster"> + <amp-img src>,
// daftar chapter = link /user/page_direct (di-render dua kali, jadi
// dedupe + sort eksplisit).
// ============================================================
const TWMANGA_PUBLIC = 'https://www.twmanga.com';
const TWMANGA_PUBLIC_HEADERS = new Headers({
  'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Referer': TWMANGA_PUBLIC + '/'
});

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

async function fetchTwmangaPage(path, options = {}) {
  const headers = new Headers(TWMANGA_PUBLIC_HEADERS);
  return safeFetch(TWMANGA_PUBLIC + path, {
    method: 'GET',
    headers,
    maxRedirects: 3,
    timeoutMs: options.timeoutMs ?? FETCH_TIMEOUT_MS
  });
}

async function handleSearch(request, env, options) {
  const methods = 'GET, HEAD, OPTIONS';
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse(request, env, { error: 'Method not allowed' }, 405, methods, { Allow: methods });
  }
  const limit = await enforceRateLimit(env, 'PROXY_RATE_LIMITER', 'search', request);
  if (!limit.allowed) {
    return jsonResponse(request, env, { error: 'Too many requests' }, 429, methods, { 'Retry-After': '60' });
  }

  const requestUrl = new URL(request.url);
  const source = String(requestUrl.searchParams.get('source') || 'twmanga').toLowerCase();
  if (source !== 'twmanga') {
    return jsonResponse(request, env, { error: 'Source not supported', supported: ['twmanga'] }, 400, methods);
  }
  const q = String(requestUrl.searchParams.get('q') || '').trim();
  if (q.length < 1 || q.length > 60) {
    return jsonResponse(request, env, { error: 'Missing or too long q parameter (1-60 chars)' }, 400, methods);
  }

  let upstream;
  try {
    upstream = await fetchTwmangaPage('/search?q=' + encodeURIComponent(q), options);
  } catch (err) {
    return jsonResponse(request, env, { error: 'Search fetch failed', detail: String((err && err.message) || err) }, 502, methods);
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    return jsonResponse(request, env, {
      error: 'Search page failed',
      status: upstream.status,
      detail: upstreamErrorDetail(upstream.body, upstream.headers.get('content-type') || '')
    }, 502, methods);
  }

  const html = new TextDecoder().decode(upstream.body);
  const re = /<a href="\/comic\/([^"?#]+)"[^>]*title="([^"]+)"[^>]*class="comics-card__poster[^"]*"[\s\S]*?<amp-img[^>]*src="([^"]+)"/gi;
  const seen = new Set();
  const results = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    const slug = decodeHtmlEntities(m[1]).trim();
    if (!slug || slug === 'sitemap' || seen.has(slug)) continue;
    seen.add(slug);
    results.push({
      title: decodeHtmlEntities(m[2]).trim(),
      slug,
      url: TWMANGA_PUBLIC + '/comic/' + slug,
      cover: decodeHtmlEntities(m[3]).trim()
    });
    if (results.length >= 30) break;
  }
  return jsonResponse(request, env, { source, query: q, total: results.length, results }, 200, methods);
}

async function handleSeries(request, env, options) {
  const methods = 'GET, HEAD, OPTIONS';
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse(request, env, { error: 'Method not allowed' }, 405, methods, { Allow: methods });
  }
  const limit = await enforceRateLimit(env, 'PROXY_RATE_LIMITER', 'series', request);
  if (!limit.allowed) {
    return jsonResponse(request, env, { error: 'Too many requests' }, 429, methods, { 'Retry-After': '60' });
  }

  const requestUrl = new URL(request.url);
  const slug = String(requestUrl.searchParams.get('slug') || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,119}$/.test(slug)) {
    return jsonResponse(request, env, { error: 'Missing or invalid slug parameter' }, 400, methods);
  }

  let upstream;
  try {
    upstream = await fetchTwmangaPage('/comic/' + encodeURIComponent(slug), options);
  } catch (err) {
    return jsonResponse(request, env, { error: 'Series fetch failed', detail: String((err && err.message) || err) }, 502, methods);
  }
  if (upstream.status === 404) {
    return jsonResponse(request, env, { error: 'Comic not found', slug }, 404, methods);
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    return jsonResponse(request, env, {
      error: 'Series page failed',
      status: upstream.status,
      detail: upstreamErrorDetail(upstream.body, upstream.headers.get('content-type') || '')
    }, 502, methods);
  }

  const html = new TextDecoder().decode(upstream.body);
  // Item daftar: <a … class="comics-chapters__item"><div><span>JUDUL</span></div></a>
  // (judul di dalam span bertingkat, bukan teks langsung di <a>).
  // Link preview "chapter terbaru" (tanpa class) tidak ikut ter-parse;
  // duplikat (S,C) tetap di-dedupe.
  const chapterRe = /<a href="\/user\/page_direct\?comic_id=([^&]+)&amp;section_slot=(\d+)&amp;chapter_slot=(\d+)"[^>]*class="comics-chapters__item"[^>]*>[\s\S]*?<span[^>]*>([^<]+)<\/span>/gi;
  const seen = new Set();
  const chapters = [];
  let m;
  while ((m = chapterRe.exec(html)) !== null) {
    const section = parseInt(m[2], 10);
    const slot = parseInt(m[3], 10);
    const key = section + '_' + slot;
    if (seen.has(key)) continue;
    seen.add(key);
    const title = decodeHtmlEntities(m[4]).trim();
    const visibleNumber = (title.match(/第(\d+)[话話]/) || [])[1];
    chapters.push({
      section,
      slot,
      number: visibleNumber ? parseInt(visibleNumber, 10) : slot,
      title,
      url: TWMANGA_PUBLIC + '/comic/chapter/' + slug + '/' + section + '_' + slot + '.html'
    });
  }
  // Terbaru dulu (section lalu slot, keduanya descending).
  chapters.sort((a, b) => (b.section - a.section) || (b.slot - a.slot));

  let title = '';
  const h1 = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
  if (h1) title = decodeHtmlEntities(h1[1]).trim();
  if (!title) {
    const t = html.match(/<title>([^<]*)<\/title>/i);
    if (t) title = decodeHtmlEntities(t[1]).replace(/\s*[-|]\s*(?:包子漫畫|包子漫画).*$/, '').trim();
  }
  let cover = '';
  const coverMatch = html.match(/<amp-img[^>]*src="([^"]+)"/i);
  if (coverMatch && !coverMatch[1].includes('default_cover')) {
    cover = decodeHtmlEntities(coverMatch[1]).trim();
  }

  if (chapters.length === 0) {
    return jsonResponse(request, env, {
      error: 'No chapters found in series page',
      slug,
      note: 'Expected /user/page_direct links. The site may have changed its markup.'
    }, 404, methods);
  }
  return jsonResponse(request, env, {
    source: 'twmanga',
    slug,
    title,
    cover,
    total: chapters.length,
    chapters
  }, 200, methods);
}

async function readRequestBodyLimited(request, maxBytes) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        return null;
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Reports are rendered by Discord as plain text: strip control characters,
// neutralize URL schemes so Discord cannot auto-link/embed them, and escape
// Markdown. Mentions are separately disabled with allowed_mentions.parse = [].
export function sanitizeForDiscord(value, maxLength) {
  let s = (value === null || value === undefined ? '' : String(value))
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/https?:\/\//gi, (match) => (match[4] === 's' || match[4] === 'S' ? 'hxxps://' : 'hxxp://'));
  s = s.replace(/\\/g, '\\\\').replace(/([*_~`|>\[\]()])/g, '\\$1');
  if (s.length > maxLength) s = s.slice(0, maxLength - 1) + '…';
  return s || '-';
}

async function handleReport(request, env, options) {
  const methods = 'POST, OPTIONS';
  const origin = request.headers.get('Origin') || '';
  if (!getAllowedOrigins(env).includes(origin)) {
    return jsonResponse(request, env, { error: 'Origin not allowed' }, 403, methods);
  }

  const limit = await enforceRateLimit(env, 'REPORT_RATE_LIMITER', 'report', request);
  if (!limit.allowed) {
    return jsonResponse(request, env, { error: 'Too many requests' }, 429, methods, { 'Retry-After': '60' });
  }

  const contentType = request.headers.get('content-type') || '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return jsonResponse(request, env, { error: 'Content-Type must be application/json' }, 415, methods);
  }

  // DISCORD_WEBHOOK_URL is a Worker secret, never a literal in this file.
  const webhookUrl = typeof env.DISCORD_WEBHOOK_URL === 'string' ? env.DISCORD_WEBHOOK_URL.trim() : '';
  if (!webhookUrl) {
    return jsonResponse(request, env, { error: 'Report endpoint not configured' }, 503, methods);
  }

  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > REPORT_BODY_LIMIT) {
    if (request.body) { try { await request.body.cancel(); } catch (_) {} }
    return jsonResponse(request, env, { error: 'Report too large' }, 413, methods);
  }

  let raw;
  try {
    raw = await readRequestBodyLimited(request, REPORT_BODY_LIMIT);
  } catch (_) {
    return jsonResponse(request, env, { error: 'Invalid request body' }, 400, methods);
  }
  if (raw === null) {
    return jsonResponse(request, env, { error: 'Report too large' }, 413, methods);
  }

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch (_) {
    return jsonResponse(request, env, { error: 'Invalid JSON body' }, 400, methods);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return jsonResponse(request, env, { error: 'Invalid JSON body' }, 400, methods);
  }

  const rawIssue = typeof payload.issue === 'string' ? payload.issue.trim() : '';
  if (rawIssue.length < 5) {
    return jsonResponse(request, env, { error: 'Issue must be at least 5 characters' }, 400, methods);
  }
  const rawNickname = typeof payload.nickname === 'string' ? payload.nickname.trim() : '';
  const rawTimestamp = typeof payload.timestamp === 'string' ? payload.timestamp.trim() : '';

  const nickname = sanitizeForDiscord(rawNickname || 'Anonymous', 80);
  const issue = sanitizeForDiscord(rawIssue, 1000);
  const timestamp = sanitizeForDiscord(rawTimestamp || '-', 64);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.discordTimeoutMs ?? DISCORD_TIMEOUT_MS);
  try {
    const discordRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        embeds: [{
          title: 'Baozi Downloader Issue Report',
          color: 34949,
          fields: [
            { name: 'Nickname', value: nickname, inline: true },
            { name: 'Issue', value: issue },
            { name: 'Timestamp', value: timestamp, inline: true }
          ]
        }]
      }),
      signal: controller.signal
    });
    if (discordRes.body) { try { await discordRes.body.cancel(); } catch (_) {} }
    if (!discordRes.ok) {
      console.log(JSON.stringify({ ts: Date.now(), event: 'report_forward_failed', status: discordRes.status }));
      return jsonResponse(request, env, { error: 'Failed to forward report' }, 502, methods);
    }
    return jsonResponse(request, env, { ok: true }, 200, methods);
  } catch (err) {
    console.log(JSON.stringify({
      ts: Date.now(),
      event: 'report_forward_error',
      error: timedOut ? 'timeout' : 'network'
    }));
    return jsonResponse(request, env, { error: 'Failed to forward report' }, 502, methods);
  } finally {
    clearTimeout(timer);
  }
}

export async function handleRequest(request, env = {}, options = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === '/report') {
    if (request.method === 'OPTIONS') return preflightResponse(request, env, 'POST, OPTIONS');
    if (request.method !== 'POST') {
      return jsonResponse(request, env, { error: 'Method not allowed' }, 405, 'POST, OPTIONS', { Allow: 'POST, OPTIONS' });
    }
    return handleReport(request, env, options);
  }
  if (path === '/search') {
    if (request.method === 'OPTIONS') return preflightResponse(request, env, 'GET, HEAD, OPTIONS');
    return handleSearch(request, env, options);
  }
  if (path === '/series') {
    if (request.method === 'OPTIONS') return preflightResponse(request, env, 'GET, HEAD, OPTIONS');
    return handleSeries(request, env, options);
  }
  if (path === '/') {
    if (request.method === 'OPTIONS') return preflightResponse(request, env, 'GET, HEAD, OPTIONS');
    return handleProxy(request, env, options);
  }
  return jsonResponse(request, env, { error: 'Not found' }, 404, 'GET, HEAD, OPTIONS');
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  }
};
