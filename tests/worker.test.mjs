import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  handleRequest,
  validateTargetUrl,
  sanitizeForDiscord,
  safeFetch,
  isAllowedHost,
  isAllowedReferer,
  getAllowedOrigins,
  enforceRateLimit
} from '../worker/index.js';

const PROXY = 'https://corsproxy.apptamvan12.workers.dev';
const ORIGIN = 'https://baozidownloader.my.id';
const DISCORD = 'https://discord.com/api/webhooks/123/token';
const ENV = { DISCORD_WEBHOOK_URL: DISCORD };
const originalFetch = globalThis.fetch;

function proxyRequest(path, init) {
  return new Request(PROXY + path, init);
}

function mockFetch(t, handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return calls;
}

function silenceLogs(t) {
  t.mock.method(console, 'log', () => {});
}

function bytes(n, fill = 0x41) {
  return new Uint8Array(n).fill(fill);
}

test('ES module default export exposes fetch', async () => {
  assert.equal(typeof worker.fetch, 'function');
});

test('validateTargetUrl allows only allowlisted HTTPS hosts on default port', () => {
  const allowed = [
    'https://twmanga.com/ch/1',
    'https://www.twmanga.com/ch/1',
    'https://tw.twmanga.com/ch/1',
    'https://cn.twmanga.com/ch/1',
    'https://twbzmg.com/ch/1',
    'https://www.twbzmg.com/ch/1',
    'https://www.baozimh.com/ch/1',
    'https://appgb1.baozimh.com/ch/1',
    'https://appgb7.bzmgapp.com/ch/1',
    'https://s1.baozicdn.com/scomic/a/1.jpg',
    'https://s.baozicdn.com/a/1.webp',
    'https://s1.bzcdn.net/a/1.jpg',
    'https://baozicdn.com/a/1.jpg',
    'https://static-tw.baozimh.com/scomic/a/1.jpg'
  ];
  for (const url of allowed) {
    const r = validateTargetUrl(url);
    assert.equal(r.ok, true, url);
  }
  const rejected = [
    ['http://www.twmanga.com/ch/1', 400],
    ['ftp://www.twmanga.com/ch/1', 400],
    ['not a url', 400],
    ['https://user:pass@www.twmanga.com/ch/1', 400],
    ['https://www.twmanga.com:8443/ch/1', 400],
    ['https://example.com/', 403],
    ['https://evil.example/?u=https://www.baozimh.com', 403],
    ['https://www.twmanga.com.evil.example/ch/1', 403],
    ['https://s1.baozicdn.com.evil.example/a.jpg', 403],
    ['https://evilbaozicdn.com/a.jpg', 403],
    ['https://app.baozimh.com/ch/1', 403],
    ['https://appgb1.baozimh.com.evil.example/ch/1', 403]
  ];
  for (const [url, status] of rejected) {
    const r = validateTargetUrl(url);
    assert.equal(r.ok, false, url);
    assert.equal(r.status, status, url);
  }
});

test('host helpers are case-insensitive and restrict referers', () => {
  assert.equal(isAllowedHost('WWW.TWMANGA.COM'), true);
  assert.equal(isAllowedHost('APPGB2.BZMGAPP.COM'), true);
  assert.equal(isAllowedHost('APPGB2.BAOZIMH.COM'), true);
  assert.equal(isAllowedHost('APPGBx.BAOZIMH.COM'), false);
  assert.equal(isAllowedHost('evil.baozimh.com'), false);
  assert.equal(isAllowedHost('static-tw.baozimh.com'), true);
  assert.equal(isAllowedHost('app.baozimh.com'), false);
  assert.equal(isAllowedHost('baozimh.com'), true);

  assert.equal(isAllowedReferer('https://www.baozimh.com/ch/1'), true);
  assert.equal(isAllowedReferer('https://baozidownloader.my.id/', {}), true);
  assert.equal(isAllowedReferer('http://www.baozimh.com/ch/1'), false);
  assert.equal(isAllowedReferer('https://evil.example/', {}), false);
  assert.equal(isAllowedReferer('', {}), false);
  assert.equal(isAllowedReferer(null, {}), false);
  assert.equal(isAllowedReferer('http://localhost:8000/', {}), false);
  assert.equal(isAllowedReferer('http://localhost:8000/', { ALLOW_LOCAL_DEV: 'true' }), true);
});

test('allowed origins are production-only unless local dev flag is enabled', () => {
  assert.deepEqual(getAllowedOrigins({}), [ORIGIN]);
  assert.ok(getAllowedOrigins({ ALLOW_LOCAL_DEV: 'true' }).includes('http://localhost:8000'));
  assert.ok(!getAllowedOrigins({ ALLOW_LOCAL_DEV: 'false' }).includes('http://localhost:8000'));
});

test('CORS is echoed only for allowed origins', async (t) => {
  mockFetch(t, () => new Response('ok', { status: 200, headers: { 'content-type': 'text/html' } }));
  let res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('https://www.twmanga.com/ch/1'), {
    headers: { Origin: ORIGIN }
  }), {});
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(res.headers.get('vary'), 'Origin');

  res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('https://www.twmanga.com/ch/1'), {
    headers: { Origin: 'https://evil.example' }
  }), {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), null);

  res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('https://www.twmanga.com/ch/1')), {});
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('OPTIONS preflight is per-path and only allows configured origins', async (t) => {
  let res = await handleRequest(proxyRequest('/', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), {});
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(res.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');

  res = await handleRequest(proxyRequest('/report', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), {});
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(res.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  assert.equal(res.headers.get('access-control-allow-headers'), 'Content-Type');

  res = await handleRequest(proxyRequest('/report', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }), {});
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('proxy rejects disallowed methods and unknown paths without touching upstream', async (t) => {
  const calls = mockFetch(t, () => { throw new Error('should not fetch'); });
  let res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('https://www.twmanga.com/'), { method: 'POST' }), {});
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, HEAD, OPTIONS');

  res = await handleRequest(proxyRequest('/worker/index.js'), {});
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

  res = await handleRequest(proxyRequest('/', { method: 'DELETE' }), {});
  assert.equal(res.status, 405);

  res = await handleRequest(proxyRequest('/report', { method: 'GET' }), ENV);
  assert.equal(res.status, 405);
  assert.equal(calls.length, 0);
});

test('proxy validates missing/invalid targets before fetching', async (t) => {
  const calls = mockFetch(t, () => { throw new Error('should not fetch'); });
  let res = await handleRequest(proxyRequest('/'), {});
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'Missing url parameter' });

  res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('https://evil.example/')), {});
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.error, 'Host not allowed');
  assert.equal(body.hostname, 'evil.example');

  res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('http://www.twmanga.com/')), {});
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0);
});

test('HTML proxy strips client credentials and unsafe upstream headers', async (t) => {
  silenceLogs(t);
  const calls = mockFetch(t, () => new Response('<html>chapter</html>', {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=60',
      'set-cookie': 'upstream=1',
      'access-control-allow-origin': '*',
      'server': 'upstream-secret'
    }
  }));
  const res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('https://www.twmanga.com/ch/1'), {
    headers: {
      Origin: ORIGIN,
      Cookie: 'session=secret',
      Authorization: 'Bearer nope',
      'X-Forwarded-For': '1.2.3.4'
    }
  }), {});

  assert.equal(res.status, 200);
  assert.equal(await res.text(), '<html>chapter</html>');
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal(res.headers.get('server'), null);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

  const sent = calls[0].init.headers;
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(sent.get('cookie'), null);
  assert.equal(sent.get('authorization'), null);
  assert.equal(sent.get('app-id'), 'cn.sts.xiaoyun.ordermeals');
  assert.equal(sent.get('referer'), 'https://appgb.baozimh.com/');
});

test('image proxy sends browser headers without app credentials', async (t) => {
  silenceLogs(t);
  const img = bytes(4096, 0x89);
  const calls = mockFetch(t, () => new Response(img, {
    status: 200,
    headers: { 'content-type': 'image/webp', 'access-control-allow-origin': '*' }
  }));
  const target = 'https://s1.baozicdn.com/scomic/ch/1.webp';
  const res = await handleRequest(proxyRequest(
    '/?url=' + encodeURIComponent(target) + '&referer=' + encodeURIComponent('https://www.baozimh.com/ch/1'),
    { headers: { Origin: ORIGIN } }
  ), {});

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal((await res.arrayBuffer()).byteLength, 4096);

  const sent = calls[0].init.headers;
  assert.equal(sent.get('app-id'), null);
  assert.equal(sent.get('device-code'), null);
  assert.equal(sent.get('referer'), 'https://www.baozimh.com/ch/1');
  assert.equal(sent.get('origin'), 'https://www.baozimh.com');
  assert.match(sent.get('accept'), /image\/webp/);
});

test('image referer falls back to target origin when unsafe', async (t) => {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(init.headers.get('referer'));
    return new Response(bytes(2048), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' }
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const res = await handleRequest(proxyRequest(
    '/?url=' + encodeURIComponent('https://s1.baozicdn.com/a/1.jpg') + '&referer=' + encodeURIComponent('https://evil.example/steal')
  ), {});
  assert.equal(res.status, 200);
  assert.equal(seen[0], 'https://s1.baozicdn.com/');
});

test('image validation rejects non-images, tiny bodies, asset paths and upstream errors', async (t) => {
  silenceLogs(t);
  const imageUrl = encodeURIComponent('https://s1.baozicdn.com/a/1.jpg');

  let calls = mockFetch(t, () => new Response('<html>nope</html>', {
    status: 200,
    headers: { 'content-type': 'text/html' }
  }));
  let res = await handleRequest(proxyRequest('/?url=' + imageUrl), {});
  assert.equal(res.status, 415);
  assert.equal((await res.json()).error, 'Upstream did not return an image');
  assert.equal(calls.length, 1);

  res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('https://s1.baozicdn.com/cover/1.jpg')), {});
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'Rejected asset path');
  assert.equal(calls.length, 1);

  globalThis.fetch = async () => new Response(bytes(100), {
    status: 200,
    headers: { 'content-type': 'image/jpeg' }
  });
  res = await handleRequest(proxyRequest('/?url=' + imageUrl), {});
  assert.equal(res.status, 418);
  assert.equal((await res.json()).error, 'Image too small to be a chapter page');

  globalThis.fetch = async () => new Response('<html>missing</html>', {
    status: 404,
    headers: { 'content-type': 'text/html' }
  });
  res = await handleRequest(proxyRequest('/?url=' + imageUrl), {});
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error, 'Image fetch failed');
  assert.match(body.detail, /missing/);
});

test('HEAD passes through without a body', async (t) => {
  silenceLogs(t);
  const calls = mockFetch(t, () => new Response('<html>hi</html>', {
    status: 200,
    headers: { 'content-type': 'text/html' }
  }));
  const res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('https://www.twmanga.com/ch/1'), {
    method: 'HEAD',
    headers: { Origin: ORIGIN }
  }), {});
  assert.equal(res.status, 200);
  assert.equal(calls[0].init.method, 'HEAD');
  assert.equal(res.body, null);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
});

test('safeFetch follows allowed redirects and drops origin-specific headers across origins', async (t) => {
  const calls = mockFetch(t, (url, init) => {
    if (url === 'https://www.twmanga.com/start') {
      assert.equal(init.headers.get('app-id'), 'cn.sts.xiaoyun.ordermeals');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://s1.baozicdn.com/final.jpg' }
      });
    }
    assert.equal(url, 'https://s1.baozicdn.com/final.jpg');
    assert.equal(init.headers.get('app-id'), null);
    assert.equal(init.headers.get('device-code'), null);
    assert.equal(init.headers.get('referer'), null);
    assert.equal(init.headers.get('user-agent'), null);
    return new Response(bytes(2048), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  });

  const result = await safeFetch('https://www.twmanga.com/start', {
    headers: { 'app-id': 'cn.sts.xiaoyun.ordermeals', 'device-code': 'abc', 'user-agent': 'x', referer: 'https://appgb.baozimh.com/' }
  });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 2);
});

test('safeFetch blocks redirects to disallowed hosts, HTTP, and credential URLs', async (t) => {
  t.after(() => { globalThis.fetch = originalFetch; });
  const cases = [
    'https://evil.example/steal',
    'http://www.twmanga.com/downgrade',
    'https://user:pass@www.twmanga.com/creds',
    'https://www.twmanga.com:8443/port',
    'https://app.baozimh.com/retired'
  ];
  for (const location of cases) {
    let count = 0;
    globalThis.fetch = async () => {
      count++;
      return new Response(null, { status: 302, headers: { location } });
    };
    await assert.rejects(() => safeFetch('https://www.twmanga.com/start'), /Redirect blocked/, location);
    assert.equal(count, 1, location);
  }
});

test('safeFetch enforces max redirects and preserves method on 307/308', async (t) => {
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, { status: 302, headers: { location: 'https://www.twmanga.com/loop' } });
  };
  await assert.rejects(() => safeFetch('https://www.twmanga.com/loop', { maxRedirects: 2 }), /Too many redirects/);
  assert.equal(calls, 3);

  let secondMethod = null;
  globalThis.fetch = async (url, init) => {
    if (url === 'https://www.twmanga.com/start') {
      return new Response(null, { status: 307, headers: { location: '/next' } });
    }
    secondMethod = init.method;
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  const result = await safeFetch('https://www.twmanga.com/start', { method: 'GET' });
  assert.equal(result.status, 200);
  assert.equal(secondMethod, 'GET');
});

test('timeout covers response streaming, not only headers', async (t) => {
  globalThis.fetch = async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
      }
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const start = Date.now();
  await assert.rejects(
    () => safeFetch('https://s1.baozicdn.com/slow.jpg', { timeoutMs: 40 }),
    /timed out/
  );
  assert.ok(Date.now() - start < 2000);

  const res = await handleRequest(proxyRequest('/?url=' + encodeURIComponent('https://s1.baozicdn.com/slow.jpg')), {}, { timeoutMs: 40 });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error, 'Proxy error');
  assert.match(body.detail, /timed out/);
});

test('body size cap aborts oversized upstream responses', async (t) => {
  globalThis.fetch = async () => new Response(bytes(2048), {
    status: 200,
    headers: { 'content-type': 'text/html' }
  });
  t.after(() => { globalThis.fetch = originalFetch; });
  await assert.rejects(
    () => safeFetch('https://www.twmanga.com/huge', { maxBytes: 512 }),
    (err) => err.code === 'TOO_LARGE' && /too large/i.test(err.message)
  );
});

test('optional rate limit bindings deny excess traffic and fail open when absent', async (t) => {
  silenceLogs(t);
  let keys = [];
  const denying = {
    limit: async ({ key }) => {
      keys.push(key);
      return { success: false };
    }
  };
  const calls = mockFetch(t, () => new Response('ok', { status: 200, headers: { 'content-type': 'text/html' } }));
  const res = await handleRequest(
    proxyRequest('/?url=' + encodeURIComponent('https://www.twmanga.com/ch/1'), {
      headers: { 'CF-Connecting-IP': '203.0.113.9' }
    }),
    { PROXY_RATE_LIMITER: denying }
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '60');
  assert.deepEqual(keys, ['proxy:203.0.113.9']);
  assert.equal(calls.length, 0);

  const ok = await enforceRateLimit({}, 'PROXY_RATE_LIMITER', 'proxy', new Request(PROXY));
  assert.deepEqual(ok, { allowed: true, configured: false });

  const throwing = { limit: async () => { throw new Error('binding down'); } };
  const fallback = await enforceRateLimit({ PROXY_RATE_LIMITER: throwing }, 'PROXY_RATE_LIMITER', 'proxy', new Request(PROXY));
  assert.deepEqual(fallback, { allowed: true, configured: true });
});

test('/report origin, method, content-type, configuration, and size checks', async (t) => {
  silenceLogs(t);
  const calls = mockFetch(t, () => { throw new Error('should not forward'); });
  const post = (headers, body, env = ENV, options = {}) => handleRequest(
    proxyRequest('/report', { method: 'POST', headers, body }),
    env,
    options
  );

  let res = await post({ 'content-type': 'application/json' }, JSON.stringify({ issue: 'hello world' }));
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'Origin not allowed');

  res = await post({ Origin: 'https://evil.example', 'content-type': 'application/json' }, JSON.stringify({ issue: 'hello world' }));
  assert.equal(res.status, 403);

  res = await post({ Origin: 'http://localhost:8000', 'content-type': 'application/json' }, JSON.stringify({ issue: 'hello world' }));
  assert.equal(res.status, 403);

  res = await post({ Origin: ORIGIN, 'content-type': 'text/plain' }, 'hello');
  assert.equal(res.status, 415);

  res = await post({ Origin: ORIGIN, 'content-type': 'application/json' }, JSON.stringify({ issue: 'hello world' }), {});
  assert.equal(res.status, 503);

  res = await post({ Origin: ORIGIN, 'content-type': 'application/json' }, 'not json');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'Invalid JSON body');

  res = await post({ Origin: ORIGIN, 'content-type': 'application/json' }, JSON.stringify(['array']));
  assert.equal(res.status, 400);

  res = await post({ Origin: ORIGIN, 'content-type': 'application/json' }, JSON.stringify({ issue: 'abc' }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'Issue must be at least 5 characters');

  res = await post({ Origin: ORIGIN, 'content-type': 'application/json' }, JSON.stringify({ issue: 'a'.repeat(9000) }));
  assert.equal(res.status, 413);

  res = await post({ Origin: ORIGIN, 'content-type': 'application/json', 'content-length': '9000' }, '{}');
  assert.equal(res.status, 413);

  assert.equal(calls.length, 0);
});

test('/report forwards sanitized report to Discord with mentions disabled', async (t) => {
  silenceLogs(t);
  const calls = mockFetch(t, (url) => {
    assert.equal(url, DISCORD);
    return new Response(null, { status: 204 });
  });

  const issue = 'Halaman rusak https://evil.example/a **tebal** @everyone\nbaris dua';
  const res = await handleRequest(proxyRequest('/report', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ nickname: 'Budi', issue, timestamp: '2026-12-27T10:00:00Z' })
  }), ENV);

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(calls.length, 1);

  const payload = JSON.parse(calls[0].init.body);
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  const fields = payload.embeds[0].fields;
  assert.equal(fields[0].name, 'Nickname');
  assert.equal(fields[0].value, 'Budi');
  assert.equal(fields[1].value, 'Halaman rusak hxxps://evil.example/a \\*\\*tebal\\*\\* @everyone baris dua');
  assert.equal(fields[2].value, '2026-12-27T10:00:00Z');
  assert.equal(JSON.stringify(payload).includes('https://evil.example'), false);
});

test('/report defaults missing optional fields and rate limits', async (t) => {
  silenceLogs(t);
  const calls = mockFetch(t, () => new Response(null, { status: 204 }));
  let res = await handleRequest(proxyRequest('/report', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ issue: 'Laporan tanpa nama' })
  }), ENV);
  assert.equal(res.status, 200);
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.embeds[0].fields[0].value, 'Anonymous');
  assert.equal(payload.embeds[0].fields[2].value, '-');

  const limiter = { limit: async ({ key }) => ({ success: key === 'report:ok' }) };
  res = await handleRequest(proxyRequest('/report', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': 'blocked' },
    body: JSON.stringify({ issue: 'Laporan lain' })
  }), { ...ENV, REPORT_RATE_LIMITER: limiter });
  assert.equal(res.status, 429);
  assert.equal(calls.length, 1);
});

test('/report returns 502 on Discord failure or timeout and never leaks internals', async (t) => {
  silenceLogs(t);
  t.after(() => { globalThis.fetch = originalFetch; });
  const makeRequest = () => proxyRequest('/report', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ issue: 'Halaman ini rusak' })
  });

  globalThis.fetch = async () => new Response('rate limited', { status: 429 });
  let res = await handleRequest(makeRequest(), ENV);
  assert.equal(res.status, 502);
  let body = await res.json();
  assert.equal(body.error, 'Failed to forward report');
  assert.equal(JSON.stringify(body).includes('rate limited'), false);

  globalThis.fetch = async () => { throw new TypeError('internal network details'); };
  res = await handleRequest(makeRequest(), ENV);
  assert.equal(res.status, 502);
  body = await res.json();
  assert.equal(JSON.stringify(body).includes('internal network details'), false);

  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  res = await handleRequest(makeRequest(), ENV, { discordTimeoutMs: 30 });
  assert.equal(res.status, 502);
});

test('sanitizeForDiscord strips control characters, neutralizes URLs, escapes Markdown, truncates', () => {
  assert.equal(sanitizeForDiscord(null, 10), '-');
  assert.equal(sanitizeForDiscord('  ', 10), '-');
  assert.equal(sanitizeForDiscord('a\u0000b\nc\td', 20), 'a b c d');
  assert.equal(sanitizeForDiscord('https://x.test/a http://y.test', 100), 'hxxps://x.test/a hxxp://y.test');
  assert.equal(sanitizeForDiscord('*a* _b_ ~c~ `d` |e| >f [g](h)', 100), '\\*a\\* \\_b\\_ \\~c\\~ \\`d\\` \\|e\\| \\>f \\[g\\]\\(h\\)');
  assert.equal(sanitizeForDiscord('back\\slash', 100), 'back\\\\slash');
  const truncated = sanitizeForDiscord('x'.repeat(50), 10);
  assert.equal(truncated.length, 10);
  assert.ok(truncated.endsWith('…'));
});

// ============================================================
// /search & /series: halaman publik twmanga, parse server-side, JSON
// ============================================================
const SEARCH_HTML = [
  '<html><body>',
  '<a href="/comic/abc-1" title="Title &amp; One" class="comics-card__poster x"><amp-img src="https://static-tw.baozimh.com/cover/abc-1.jpg?w=285&amp;h=375"></amp-img></a>',
  '<a href="/comic/def-2" title="Second" class="comics-card__poster"><amp-img src="https://static-tw.baozimh.com/cover/def-2.jpg"></amp-img></a>',
  '<a href="/comic/abc-1" title="Title &amp; One" class="comics-card__poster x"><amp-img src="https://static-tw.baozimh.com/cover/abc-1.jpg"></amp-img></a>',
  '</body></html>'
].join('\n');

const SERIES_HTML = [
  '<!doctype html><html><head><title>Solo Quest - 包子漫畫</title></head><body>',
  '<h1 class="comic-title">Solo Quest</h1>',
  '<amp-img src="https://static-tw.baozimh.com/cover/solo-quest.jpg"></amp-img>',
  // Preview "chapter terbaru" (tanpa class, teks langsung) — TIDAK boleh ter-parse.
  '<a href="/user/page_direct?comic_id=solo-quest_hsvfkb&amp;section_slot=0&amp;chapter_slot=7" rel="noopener">Chapter 7</a>',
  // Item daftar: judul di dalam <div><span> bertingkat.
  '<a href="/user/page_direct?comic_id=solo-quest_hsvfkb&amp;section_slot=0&amp;chapter_slot=3" class="comics-chapters__item" data-v-x><div style="flex: 1;"><span>Chapter 3</span></div></a>',
  '<a href="/user/page_direct?comic_id=solo-quest_hsvfkb&amp;section_slot=0&amp;chapter_slot=5" class="comics-chapters__item" data-v-x><div style="flex: 1;"><span>Chapter 5</span></div></a>',
  '<a href="/user/page_direct?comic_id=solo-quest_hsvfkb&amp;section_slot=0&amp;chapter_slot=3" class="comics-chapters__item" data-v-x><div style="flex: 1;"><span>Chapter 3</span></div></a>',
  '</body></html>'
].join('\n');

test('/search returns parsed, deduped JSON works from twmanga', async (t) => {
  silenceLogs(t);
  const calls = mockFetch(t, () => new Response(SEARCH_HTML, {
    status: 200,
    headers: { 'content-type': 'text/html' }
  }));
  const res = await handleRequest(proxyRequest('/search?source=twmanga&q=solo', {
    headers: { Origin: ORIGIN }
  }), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.source, 'twmanga');
  assert.equal(body.total, 2, 'duplicate slug must be deduped');
  assert.equal(body.results[0].title, 'Title & One', 'entities decoded');
  assert.equal(body.results[0].slug, 'abc-1');
  assert.equal(body.results[0].url, 'https://www.twmanga.com/comic/abc-1');
  assert.equal(body.results[0].cover, 'https://static-tw.baozimh.com/cover/abc-1.jpg?w=285&h=375');
  assert.match(calls[0].url, /www\.twmanga\.com\/search\?q=solo/);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
});

test('/search validates input and preflight before fetching', async (t) => {
  const calls = mockFetch(t, () => { throw new Error('should not fetch'); });
  let res = await handleRequest(proxyRequest('/search'), {});
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /q parameter/);
  res = await handleRequest(proxyRequest('/search?q=x&source=wmanhua'), {});
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'Source not supported');
  res = await handleRequest(proxyRequest('/search?q=x', { method: 'POST' }), {});
  assert.equal(res.status, 405);
  res = await handleRequest(proxyRequest('/search?q=x', {
    method: 'OPTIONS',
    headers: { Origin: ORIGIN }
  }), {});
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(calls.length, 0, 'no upstream fetch on validation/preflight');
});

test('/series follows redirects, dedupes, and sorts chapters descending', async (t) => {
  silenceLogs(t);
  mockFetch(t, (url) => {
    if (url.indexOf('/comic/solo-quest_hsvfkb') === -1) {
      return new Response(null, {
        status: 301,
        headers: { location: 'https://www.twmanga.com/comic/solo-quest_hsvfkb' }
      });
    }
    return new Response(SERIES_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
  });
  const res = await handleRequest(proxyRequest('/series?slug=solo-quest'), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.slug, 'solo-quest');
  assert.equal(body.title, 'Solo Quest');
  assert.equal(body.total, 2, 'duplicate chapter links must be deduped');
  assert.equal(body.chapters[0].slot, 5, 'newest (highest slot) first');
  assert.equal(body.chapters[0].url, 'https://www.twmanga.com/comic/chapter/solo-quest/0_5.html');
  assert.equal(body.chapters[1].slot, 3);
  assert.equal(body.cover, 'https://static-tw.baozimh.com/cover/solo-quest.jpg');
});

test('/series validates slug and maps upstream 404/5xx', async (t) => {
  const calls = mockFetch(t, () => { throw new Error('should not fetch'); });
  let res = await handleRequest(proxyRequest('/series?slug=' + encodeURIComponent('../../etc')), {});
  assert.equal(res.status, 400);
  res = await handleRequest(proxyRequest('/series'), {});
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0);

  mockFetch(t, () => new Response('<html>404</html>', {
    status: 404,
    headers: { 'content-type': 'text/html' }
  }));
  res = await handleRequest(proxyRequest('/series?slug=solo-quest'), {});
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'Comic not found');
});

test('cover path is allowed on static-tw.baozimh.com only', async (t) => {
  silenceLogs(t);
  const img = bytes(4096, 0x89);
  const imgResponse = () => new Response(img, {
    status: 200,
    headers: { 'content-type': 'image/jpeg' }
  });

  let calls = mockFetch(t, imgResponse);
  let res = await handleRequest(proxyRequest(
    '/?url=' + encodeURIComponent('https://static-tw.baozimh.com/cover/a.jpg'),
    { headers: { Origin: ORIGIN } }
  ), {});
  assert.equal(res.status, 200, 'first-party mirror /cover/ must pass');
  assert.equal(calls.length, 1);

  calls = mockFetch(t, imgResponse);
  res = await handleRequest(proxyRequest(
    '/?url=' + encodeURIComponent('https://s1.baozicdn.com/cover/a.jpg'),
    { headers: { Origin: ORIGIN } }
  ), {});
  assert.equal(res.status, 400, '/cover/ on generic CDNs stays rejected');
  assert.equal((await res.json()).error, 'Rejected asset path');
});
