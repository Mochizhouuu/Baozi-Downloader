// Cloudflare Worker for Baozi Downloader: allowlisted CORS proxy + /report endpoint.
//
// Two request kinds are distinguished:
//  - chapter HTML (appgb hosts): app credentials + generic app Referer
//  - raw image bytes (image CDN hosts): browser-style headers + explicit
//    ?referer=, never the app credentials (matching the working Trial Fetch
//    worker). Redirects are re-validated against the allowlist on every hop.

const ALLOWED_TARGET_HOSTS = [
  'twmanga.com',
  'www.twmanga.com',
  'app.baozimh.com',
  'baozimh.com',
  'www.baozimh.com',
  'static-tw.baozimh.com'
];

const APPGB_HOST_PATTERN = /^appgb\d*\.(?:baozimh\.com|bzmgapp\.com)$/;
const IMAGE_CDN_SUFFIXES = ['baozimh.com', 'baozicdn.com', 'bzcdn.net'];

const HTML_HOSTS = new Set([
  'baozimh.com', 'www.baozimh.com', 'app.baozimh.com',
  'twmanga.com', 'www.twmanga.com'
]);

function isImageCdnHost(hostname) {
  const h = String(hostname).toLowerCase();
  if (HTML_HOSTS.has(h) || APPGB_HOST_PATTERN.test(h)) return false;
  return IMAGE_CDN_SUFFIXES.some(suffix => h === suffix || h.endsWith('.' + suffix));
}

function isAllowedHost(hostname) {
  const h = String(hostname).toLowerCase();
  // Baozi rotates CDN subdomains; accept any subdomain of the registrable
  // domains it owns, but never an unrelated or look-alike host.
  return ALLOWED_TARGET_HOSTS.includes(h) ||
    h.endsWith('.baozimh.com') ||
    h.endsWith('.baozicdn.com') || h === 'baozicdn.com' ||
    h.endsWith('.bzcdn.net') || h === 'bzcdn.net' ||
    h.endsWith('.bzmgapp.com') ||
    APPGB_HOST_PATTERN.test(h);
}

// Only the frontend origins below may read proxy responses. A referer coming
// from the browser must also be one of these origins or an allowed Baozi host,
// otherwise it is ignored and the image's own origin is used.
const ALLOWED_ORIGINS = [
  'https://baozidownloader.my.id',
  'https://baozidownloader.netlify.app',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
];

function corsHeadersFor(request) {
  const origin = request.headers.get('Origin');
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeadersFor(request), 'Content-Type': 'application/json; charset=utf-8' }
  });
}

function isAllowedReferer(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' &&
      (ALLOWED_ORIGINS.includes(u.origin) || isAllowedHost(u.hostname));
  } catch (_) {
    return false;
  }
}

// App credentials are origin-specific. They must be dropped when a redirect
// crosses to another origin so they are never leaked to a third-party host.
const ORIGIN_SPECIFIC_HEADERS = [
  'origin', 'referer', 'app-id', 'device-code', 'device-id',
  'app-version', 'user-agent', 'cookie', 'authorization'
];

const MAX_FETCH_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15000;

function limitResponseSize(response, maxBytes) {
  if (!response.body) return response;
  let received = 0;
  const limited = new TransformStream({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > maxBytes) {
        controller.error(new Error(`Response too large (exceeded ${maxBytes} bytes)`));
        return;
      }
      controller.enqueue(chunk);
    }
  });
  return new Response(response.body.pipeThrough(limited), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

// fetch() with manual redirects: every hop is checked against the host
// allowlist, method/body follow HTTP semantics, and a default timeout guards
// every subrequest. Body size is enforced while streaming, not by trusting
// Content-Length.
async function safeFetch(url, options = {}, maxRedirects = 5) {
  const hasOwnSignal = Boolean(options.signal);
  const timeoutController = hasOwnSignal ? null : new AbortController();
  const timeoutId = timeoutController
    ? setTimeout(() => timeoutController.abort(), FETCH_TIMEOUT_MS)
    : null;

  try {
    let currentUrl = url;
    let currentMethod = options.method || 'GET';
    let currentBody = options.body;
    let currentHeaders = options.headers instanceof Headers
      ? new Headers(options.headers)
      : new Headers(options.headers || {});
    const originalOrigin = new URL(url).origin;

    for (let i = 0; i <= maxRedirects; i++) {
      let res;
      try {
        res = await fetch(currentUrl, {
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          redirect: 'manual',
          signal: hasOwnSignal ? options.signal : timeoutController.signal
        });
      } catch (err) {
        if (err.name === 'AbortError' && !hasOwnSignal) {
          throw new Error(`Upstream timed out after ${FETCH_TIMEOUT_MS}ms`);
        }
        throw err;
      }

      const isRedirect = res.status >= 300 && res.status < 400;
      if (!isRedirect) return limitResponseSize(res, MAX_FETCH_BYTES);
      if (res.body) { try { await res.body.cancel(); } catch (_) {} }

      const location = res.headers.get('location');
      if (!location) return res;
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch (_) {
        throw new Error(`Invalid redirect Location: ${location}`);
      }
      if (!['http:', 'https:'].includes(nextUrl.protocol) || !isAllowedHost(nextUrl.hostname)) {
        throw new Error(`Redirect to disallowed host blocked: ${nextUrl.hostname}`);
      }

      if (res.status === 303 ||
          ((res.status === 301 || res.status === 302) && !['GET', 'HEAD'].includes(currentMethod))) {
        currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders.delete('content-type');
      }
      // 307/308 keep the original method and body.

      if (nextUrl.origin !== originalOrigin) {
        for (const h of ORIGIN_SPECIFIC_HEADERS) currentHeaders.delete(h);
      }
      currentUrl = nextUrl.toString();
    }
    throw new Error('Too many redirects');
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function buildRequestHeaders(targetUrl, referer, isImageRequest) {
  if (isImageRequest) {
    // Raw image bytes: mimic the browser image request, not the app API call.
    const safeReferer = isAllowedReferer(referer) ? referer : targetUrl.origin + '/';
    let origin;
    try { origin = new URL(safeReferer).origin; } catch (_) { origin = targetUrl.origin; }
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
    'app-version': '1.0.31',
    'Accept-Encoding': 'gzip',
    'Connection': 'Keep-Alive'
  });
}

addEventListener('fetch', event => {
  event.respondWith(handleRequest(event.request));
});

async function handleRequest(request) {
  const corsHeaders = corsHeadersFor(request);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const url = new URL(request.url);

  // ---- Issue report: forward to the Discord webhook configured as a secret ----
  if (url.pathname === '/report') {
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: corsHeaders });
    }
    return handleReport(request, corsHeaders);
  }

  if (request.method !== 'GET') {
    return new Response('Method not allowed', { status: 405, headers: corsHeaders });
  }

  const targetUrl = url.searchParams.get('url');
  if (!targetUrl) {
    return new Response('Missing url parameter', { status: 400, headers: corsHeaders });
  }

  let targetUrlObj;
  try {
    targetUrlObj = new URL(targetUrl);
  } catch (_) {
    return new Response('Invalid url parameter', { status: 400, headers: corsHeaders });
  }
  if (targetUrlObj.protocol !== 'https:') {
    return new Response('Only HTTPS targets allowed', { status: 400, headers: corsHeaders });
  }
  if (!isAllowedHost(targetUrlObj.hostname)) {
    return jsonResponse(request, { error: 'Host not allowed', hostname: targetUrlObj.hostname }, 403);
  }

  const referer = url.searchParams.get('referer') || '';
  const imageHost = isImageCdnHost(targetUrlObj.hostname);
  const isImageRequest = imageHost || url.searchParams.get('kind') === 'image';

  // Keep the CDN from leaking junk: obvious cover/logo/placeholder paths are
  // rejected up-front, and any image that comes back very small (a 1x1
  // placeholder or a cropped logo) is dropped too.
  if (isImageRequest && /(^|\/)(cover|logo|icon|thumb|placeholder|ad-|banner)([\/]|$)/i.test(targetUrlObj.pathname)) {
    return jsonResponse(request, { error: 'Rejected asset path', pathname: targetUrlObj.pathname }, 400);
  }
  const MIN_IMAGE_BYTES = 1024; // ~1 KB: real chapter pages are far larger

  const headers = buildRequestHeaders(targetUrlObj, referer, isImageRequest);

  try {
    const response = await safeFetch(targetUrlObj.toString(), { method: 'GET', headers });

    if (isImageRequest) {
      if (!response.ok) {
        const error = await readUpstreamError(response, `HTTP ${response.status}`);
        if (response.body) { try { await response.body.cancel(); } catch (_) {} }
        return jsonResponse(request, { error: 'Image fetch failed', detail: error, hostname: targetUrlObj.hostname }, 502);
      }
      const contentType = response.headers.get('content-type') || '';
      if (contentType && !/^image\//i.test(contentType) && !contentType.includes('octet-stream')) {
        if (response.body) { try { await response.body.cancel(); } catch (_) {} }
        return jsonResponse(request, {
          error: 'Upstream did not return an image', contentType, hostname: targetUrlObj.hostname
        }, 415);
      }
      const declared = parseInt(response.headers.get('content-length') || '', 10);
      if (Number.isFinite(declared) && declared > 0 && declared < MIN_IMAGE_BYTES) {
        if (response.body) { try { await response.body.cancel(); } catch (_) {} }
        return jsonResponse(request, { error: 'Image too small to be a chapter page', bytes: declared }, 418);
      }
    }

    console.log(JSON.stringify({
      ts: Date.now(),
      kind: isImageRequest ? 'image' : 'html',
      target: targetUrlObj.hostname,
      status: response.status
    }));

    const responseHeaders = new Headers(response.headers);
    Object.entries(corsHeaders).forEach(([k, v]) => responseHeaders.set(k, v));
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders
    });
  } catch (err) {
    console.log(JSON.stringify({
      ts: Date.now(), kind: isImageRequest ? 'image' : 'html',
      target: targetUrlObj.hostname, error: err.message
    }));
    return jsonResponse(request, { error: 'Proxy error', detail: err.message }, 502);
  }
}

async function readUpstreamError(response, fallback) {
  const contentType = response.headers.get('content-type') || '';
  try {
    if (contentType.includes('application/json')) {
      const body = await response.json();
      return body.error || body.detail || fallback;
    }
    return (await response.text()).slice(0, 160) || fallback;
  } catch (_) {
    return fallback;
  }
}

async function handleReport(request, corsHeaders) {
  // DISCORD_WEBHOOK_URL is a Worker secret, never a literal in this file.
  const webhookUrl = typeof DISCORD_WEBHOOK_URL === 'undefined' ? undefined : DISCORD_WEBHOOK_URL;
  if (!webhookUrl) {
    return new Response('Report endpoint not configured', { status: 500, headers: corsHeaders });
  }

  let payload;
  try {
    payload = await request.json();
  } catch (_) {
    return new Response('Invalid JSON body', { status: 400, headers: corsHeaders });
  }

  const nickname = String(payload.nickname || 'Anonymous').slice(0, 256);
  const issue = String(payload.issue || '').slice(0, 1024);
  const timestamp = String(payload.timestamp || '').slice(0, 64);

  if (issue.trim().length < 5) {
    return new Response('Missing issue', { status: 400, headers: corsHeaders });
  }

  try {
    const discordRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [{
          title: 'Baozi Downloader Issue Report',
          color: 34949,
          fields: [
            { name: 'Nickname', value: nickname, inline: true },
            { name: 'Issue', value: issue },
            { name: 'Timestamp', value: timestamp || '-', inline: true }
          ]
        }]
      })
    });
    if (!discordRes.ok) {
      return new Response('Failed to forward report', { status: 502, headers: corsHeaders });
    }
    return new Response('OK', { status: 200, headers: corsHeaders });
  } catch (err) {
    return new Response(`Report error: ${err.message}`, { status: 500, headers: corsHeaders });
  }
}
