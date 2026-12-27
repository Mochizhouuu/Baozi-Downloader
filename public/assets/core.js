/* Baozi Downloader — pure helpers shared by the browser app and Node tests.
 * No DOM globals are touched at import time; DOMParser is injected for HTML
 * parsing so tests can use jsdom. */

export const PROXY_URL = 'https://corsproxy.apptamvan12.workers.dev';
export const MATCH_THRESHOLDS = [0.50, 0.58, 0.70];
export const DEFAULT_MATCH_THRESHOLD = 0.58;
export const BANNER_HEIGHT = 200;
export const MIN_IMAGE_WIDTH = 300;
export const MIN_IMAGE_HEIGHT = 400;
export const MAX_ASPECT_RATIO = 8;
export const MIN_CONTENT_HEIGHT = 200;

// Baozi rotates app subdomains; .com is the trusted core domain and
// bzmgapp.com stays as a fallback because its TLS setup has been flaky.
export const BAOZI_APP_HOSTS = [1, 2, 3].flatMap(function (n) {
    return ['baozimh.com', 'bzmgapp.com'].map(function (domain) {
        return 'appgb' + n + '.' + domain;
    });
});

export const CHAPTER_MIRROR_HOSTS = [
    'www.twmanga.com', 'tw.twmanga.com', 'cn.twmanga.com',
    'www.twbzmg.com', 'twbzmg.com', 'www.baozimh.com'
];

// Must stay in sync with the worker allowlist (worker/index.js).
export const ALLOWED_CHAPTER_HOSTS = [
    'twmanga.com', 'www.twmanga.com', 'tw.twmanga.com', 'cn.twmanga.com',
    'twbzmg.com', 'www.twbzmg.com',
    'baozimh.com', 'www.baozimh.com'
].concat(BAOZI_APP_HOSTS);

// app.baozimh.com is behind a Cloudflare challenge; never request it, but
// still rewrite old pasted chapter links to the appgb hosts.
const RETIRED_CHAPTER_HOSTS = ['app.baozimh.com'];

export const IMAGE_HOST_SUFFIXES = ['baozicdn.com', 'bzcdn.net'];
export const STATIC_IMAGE_HOST = 'static-tw.baozimh.com';

const CHAPTER_PATH_PATTERN = /^\/comic\/chapter\/([^/]+)\/([^/?#]+)\.html$/i;
const APP_CHAPTER_PATH_PATTERN = /^\/baozimhapp\/comic\/chapter\/([^/]+)\/([^/?#]+)\.html$/i;

export function isAllowedChapterHost(hostname) {
    var host = String(hostname || '').toLowerCase();
    return ALLOWED_CHAPTER_HOSTS.indexOf(host) >= 0;
}

export function isAllowedImageUrl(u) {
    try {
        var url = new URL(u);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
        var host = url.hostname.toLowerCase();
        if (host === STATIC_IMAGE_HOST) return true;
        return IMAGE_HOST_SUFFIXES.some(function (suffix) {
            return host === suffix || host.endsWith('.' + suffix);
        });
    } catch (e) { return false; }
}

// Validate what the user pasted before touching the network.
export function normalizeChapterInput(inputUrl) {
    var value = String(inputUrl || '').trim();
    if (!value) return { ok: false, code: 'empty' };
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
    var urlObj;
    try { urlObj = new URL(value); } catch (e) { return { ok: false, code: 'format' }; }
    if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') return { ok: false, code: 'format' };
    if (!urlObj.hostname || urlObj.username || urlObj.password) return { ok: false, code: 'format' };
    var host = urlObj.hostname.toLowerCase();
    if (!isAllowedChapterHost(host) && RETIRED_CHAPTER_HOSTS.indexOf(host) < 0) {
        return { ok: false, code: 'host', host: host };
    }
    return { ok: true, url: urlObj.href, host: host };
}

export function formatThresholdValue(v) {
    var n = Number(v);
    return Number.isFinite(n) ? n.toFixed(2) : DEFAULT_MATCH_THRESHOLD.toFixed(2);
}

// Decide whether a scored banner region counts as a banner. At the strict
// 0.70 setting the weaker dark-text override is disabled, so pages whose
// template score is clearly below the strict threshold are left intact.
export function isBannerMatch(scores, threshold) {
    var s = scores || {};
    var limit = Number.isFinite(threshold) ? threshold : DEFAULT_MATCH_THRESHOLD;
    var gray = s.grayScore || 0, edge = s.edgeScore || 0, dark = s.darkScore || 0, mask = s.maskScore || 0;
    var hasShapeEvidence = gray >= 0.30 || edge >= 0.18 || dark >= 0.28;
    var widthAcceptable = s.widthDiff <= 0.50;
    var strongTextEvidence = dark >= 0.42 && (gray >= 0.22 || edge >= 0.12 || mask >= 0.88);
    var veryHighTemplateEvidence = mask >= 0.93 && gray >= 0.45;
    var normalMatch = (s.score || 0) >= limit && hasShapeEvidence && widthAcceptable;
    var overrideAllowed = limit < 0.70;
    return Boolean(normalMatch || (overrideAllowed && strongTextEvidence) || veryHighTemplateEvidence);
}

// Plan top/bottom banner crops without cutting away too much of the page.
// If both detected banners cannot be removed safely, only the stronger edge
// is cropped; if even that would leave too little content, nothing is cut.
export function planBannerCrops(height, top, bottom, bannerHeight) {
    var maxBanner = Number.isFinite(bannerHeight) && bannerHeight > 0 ? bannerHeight : BANNER_HEIGHT;
    var h = Number(height) || 0;
    var topInfo = top || {};
    var bottomInfo = bottom || {};
    function edgeCut(info) {
        if (!info.isBanner) return 0;
        var wanted = Number.isFinite(info.cropHeight) ? info.cropHeight : maxBanner;
        return Math.max(0, Math.min(wanted, maxBanner, Math.max(0, h - 1)));
    }
    var cutTop = edgeCut(topInfo);
    var cutBot = edgeCut(bottomInfo);
    if (!cutTop && !cutBot) return { cutTop: 0, cutBot: 0 };
    var minContent = Math.max(MIN_CONTENT_HEIGHT, Math.round(h * 0.4));
    if (h - cutTop - cutBot >= minContent) return { cutTop: cutTop, cutBot: cutBot };
    var topFirst = (topInfo.score || 0) >= (bottomInfo.score || 0);
    var candidates = topFirst
        ? [{ cutTop: cutTop, cutBot: 0 }, { cutTop: 0, cutBot: cutBot }]
        : [{ cutTop: 0, cutBot: cutBot }, { cutTop: cutTop, cutBot: 0 }];
    for (var i = 0; i < candidates.length; i++) {
        var c = candidates[i];
        if ((c.cutTop || c.cutBot) && h - c.cutTop - c.cutBot >= minContent) return c;
    }
    return { cutTop: 0, cutBot: 0 };
}

// Identify common web image formats from magic bytes. Returns an extension
// ('jpg', 'png', 'webp', 'gif', 'avif') or '' when unknown.
export function sniffImageType(input) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
    if (bytes.length < 4) return '';
    function ascii(start, end) {
        var out = '';
        for (var i = start; i < end && i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
        return out;
    }
    if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'jpg';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
        bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) return 'png';
    if (bytes.length >= 6) {
        var gif = ascii(0, 6);
        if (gif === 'GIF87a' || gif === 'GIF89a') return 'gif';
    }
    if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
    if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') {
        var boxSize = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
        var boxEnd = Math.min(bytes.length, boxSize >= 16 ? boxSize : 16, 64);
        var major = ascii(8, 12);
        if (major === 'avif' || major === 'avis') return 'avif';
        for (var off = 16; off + 4 <= boxEnd; off += 4) {
            var brand = ascii(off, off + 4);
            if (brand === 'avif' || brand === 'avis') return 'avif';
        }
    }
    return '';
}

// Run worker(item) over items with at most `limit` in flight. Every started
// runner settles before the first error is rethrown, so background work never
// outlives the caller's cleanup (finally / abort) block.
export async function mapWithConcurrency(items, limit, worker, signal) {
    var list = items || [];
    var index = 0;
    var firstError = null;
    function abortError() {
        var err = new Error('Aborted');
        err.name = 'AbortError';
        return err;
    }
    async function run() {
        while (index < list.length) {
            if (firstError) return;
            if (signal && signal.aborted) {
                if (!firstError) firstError = abortError();
                return;
            }
            var current = index++;
            try {
                await worker(list[current], current);
            } catch (err) {
                if (!firstError) firstError = err;
                return;
            }
        }
    }
    var maxRunners = Math.max(1, Math.min(limit || 1, list.length));
    var runners = [];
    for (var i = 0; i < maxRunners; i++) runners.push(run());
    await Promise.all(runners.map(function (p) {
        return p.catch(function (err) { if (!firstError) firstError = err; });
    }));
    if (firstError) throw firstError;
}

export function describeInputProblem(problem) {
    var code = problem && problem.code;
    if (code === 'empty') return 'Tempel URL chapter dulu.';
    if (code === 'host') {
        return 'Domain "' + (problem.host || 'tersebut') + '" tidak didukung. Gunakan tautan chapter dari Baozi/TWManga (twmanga.com, twbzmg.com, baozimh.com).';
    }
    return 'Format URL tidak valid. Contoh: https://www.twmanga.com/comic/chapter/judul/id.html';
}

export function describeDownloadError(err) {
    var code = err && err.code;
    var message = String((err && err.message) || '');
    if (err && err.name === 'AbortError') return 'Unduhan dibatalkan.';
    if (code === 'PROXY_UNREACHABLE') return 'Proxy tidak dapat dijangkau. Periksa koneksi internet lalu coba lagi.';
    if (code === 'CHAPTER_FETCH') return 'Gagal mengambil halaman chapter. Proxy atau host sedang bermasalah; coba lagi beberapa saat.';
    if (code === 'NO_IMAGES') return 'Tidak ada gambar chapter yang ditemukan. Pastikan tautan mengarah ke halaman chapter, bukan daftar chapter.';
    if (code === 'ALL_FAILED') return 'Semua gambar gagal diunduh. Periksa koneksi lalu coba lagi.';
    if (code === 'NO_VALID_PAGES') return 'Tidak ada halaman yang bisa disimpan. Semua gambar terlalu kecil atau bukan halaman chapter.';
    if (code === 'OPENCV_NOT_READY') return 'Templat OpenCV belum siap. Muat ulang templat lalu coba lagi.';
    if (code === 'INVALID_URL') return 'URL tidak valid. Periksa kembali tautan chapter yang ditempel.';
    if (/timeout|waktu habis/i.test(message)) return 'Waktu habis saat menghubungi server. Coba lagi.';
    if (/failed to fetch|networkerror|load failed/i.test(message)) return 'Koneksi ke proxy gagal. Periksa internet lalu coba lagi.';
    return 'Terjadi kesalahan saat mengunduh. Coba lagi beberapa saat.';
}

export function describeReportError(err) {
    var status = err && err.status;
    var code = err && err.code;
    if (code === 'TIMEOUT') return 'Waktu habis saat mengirim laporan. Periksa koneksi lalu coba lagi.';
    if (!status) return 'Gagal mengirim laporan. Periksa koneksi internet lalu coba lagi.';
    if (status === 429) return 'Terlalu banyak laporan dikirim. Tunggu sebentar lalu coba lagi.';
    if (status === 403) return 'Laporan ditolak. Buka situs lewat domain resmi lalu coba lagi.';
    if (status === 503) return 'Layanan laporan sedang tidak tersedia. Coba lagi nanti.';
    if (status === 413) return 'Laporan terlalu panjang. Persingkat deskripsi lalu coba lagi.';
    if (status === 400) return 'Laporan tidak valid. Periksa nama dan deskripsi lalu coba lagi.';
    return 'Gagal mengirim laporan (server membalas ' + status + '). Coba lagi beberapa saat.';
}

export function chapterKeyFromPath(pathname) {
    var match = String(pathname || '').match(CHAPTER_PATH_PATTERN);
    if (!match) return null;
    return { comic: match[1], chapter: match[2] };
}

// Returns chapter HTML candidates in the order they should be tried:
//  - old /comic/chapter/... links: appgb hosts first (same behavior as V4),
//    then the original URL, then the remaining mirrors;
//  - appgb links: itself first, then the other appgb hosts;
//  - everything else on an allowed host: the original URL, then mirrors.
export function convertChapterUrlCandidates(inputUrl) {
    var value = String(inputUrl || '').trim();
    if (!value) return [];
    if (!/^https?:\/\//i.test(value)) value = 'https://' + value;
    var urlObj;
    try { urlObj = new URL(value); } catch (e) { return [value]; }
    if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') return [value];

    var host = urlObj.hostname.toLowerCase();
    var pathname = urlObj.pathname;
    var search = urlObj.search;
    var original = 'https://' + urlObj.host + pathname + search;
    var list = [];
    function pushUnique(u) {
        if (list.indexOf(u) < 0) list.push(u);
    }

    if (BAOZI_APP_HOSTS.indexOf(host) >= 0) {
        pushUnique(original);
        var appKey = pathname.match(APP_CHAPTER_PATH_PATTERN);
        if (appKey) {
            BAOZI_APP_HOSTS.forEach(function (h) {
                if (h === host) return;
                pushUnique('https://' + h + '/baozimhapp/comic/chapter/' + appKey[1] + '/' + appKey[2] + '.html' + search);
            });
        }
        return list;
    }

    var retired = RETIRED_CHAPTER_HOSTS.indexOf(host) >= 0;
    if (ALLOWED_CHAPTER_HOSTS.indexOf(host) < 0 && !retired) return [original];

    var key = chapterKeyFromPath(pathname);
    if (key) {
        BAOZI_APP_HOSTS.forEach(function (h) {
            pushUnique('https://' + h + '/baozimhapp/comic/chapter/' + key.comic + '/' + key.chapter + '.html' + search);
        });
    }
    if (!retired) pushUnique(original);
    CHAPTER_MIRROR_HOSTS.forEach(function (h) {
        if (h === host) return;
        pushUnique('https://' + h + pathname + search);
    });
    return list;
}

export function convertImageUrl(u) {
    return String(u).replace(/^http:\/\//i, 'https://').replace(
        /^https:\/\/[\w.-]+\.(?:baozicdn\.com|bzcdn\.net)\/(.+)$/i,
        'https://' + STATIC_IMAGE_HOST + '/$1'
    );
}

export function originalWatermarkedUrl(u) {
    if (!/^https:\/\/static-tw\.baozimh\.com\//i.test(u)) return null;
    return u.replace(/^https:\/\/static-tw\.baozimh\.com\//i, 'https://s1.baozicdn.com/');
}

export function numericPart(u) {
    var segment = String(u).split('/').pop().split('?')[0];
    var match = segment.match(/(\d+)/);
    return match ? parseInt(match[1], 10) : Infinity;
}

export function parseDataIndex(value) {
    if (value === null || value === undefined) return NaN;
    var text = String(value).trim();
    if (!/^-?\d+$/.test(text)) return NaN;
    var n = parseInt(text, 10);
    return Number.isSafeInteger(n) ? n : NaN;
}

export function looksLikeChapterImage(img, u) {
    if (/(thumb|icon|avatar|logo|sponsor|watermark|advert|banner|cover)/i.test(u)) return false;
    var dw = parseInt(img.getAttribute('data-w') || '', 10);
    var dh = parseInt(img.getAttribute('data-h') || '', 10);
    if (Number.isFinite(dw) && dw > 0 && dw < MIN_IMAGE_WIDTH) return false;
    if (Number.isFinite(dh) && dh > 0 && dh < MIN_IMAGE_HEIGHT) return false;
    if (Number.isFinite(dw) && Number.isFinite(dh) && dw > 0 && dh > 0 && Math.max(dw, dh) / Math.min(dw, dh) > MAX_ASPECT_RATIO) return false;
    return true;
}

// Parse a srcset/descriptor list and return the highest-resolution URL.
export function pickFromSrcset(srcset) {
    if (!srcset) return '';
    var parts = String(srcset).split(',');
    var best = '';
    var bestScore = -1;
    for (var i = 0; i < parts.length; i++) {
        var part = parts[i].trim();
        if (!part || /^data:/i.test(part)) continue;
        var tokens = part.split(/\s+/);
        var url = tokens[0];
        if (!url) continue;
        var score = 0;
        if (tokens[1]) {
            var width = tokens[1].match(/^(\d+(?:\.\d+)?)w$/);
            var density = tokens[1].match(/^(\d+(?:\.\d+)?)x$/);
            if (width) score = parseFloat(width[1]);
            else if (density) score = parseFloat(density[1]) * 1000;
        }
        if (score > bestScore) { bestScore = score; best = url; }
    }
    return best;
}

const IMAGE_SOURCE_ATTRS = [
    'data-src', 'data-lazy-src', 'data-original', 'data-cfsrc', 'data-url', 'data-original-src'
];
const IMAGE_SRCSET_ATTRS = ['data-srcset', 'srcset'];

export function listImageSourceCandidates(img) {
    var out = [];
    IMAGE_SOURCE_ATTRS.forEach(function (name) {
        var value = (img.getAttribute(name) || '').trim();
        if (value && !/^data:/i.test(value)) out.push(value);
    });
    IMAGE_SRCSET_ATTRS.forEach(function (name) {
        var picked = pickFromSrcset(img.getAttribute(name) || '');
        if (picked && !/^data:/i.test(picked)) out.push(picked);
    });
    var src = (img.getAttribute('src') || '').trim();
    if (src && !/^data:/i.test(src)) out.push(src);
    return out;
}

function resolveImageCandidate(raw, baseUrl) {
    var absolute;
    try { absolute = new URL(raw, baseUrl).href; } catch (e) { return ''; }
    if (!/^https?:\/\//i.test(absolute)) return '';
    var converted = convertImageUrl(absolute);
    return isAllowedImageUrl(converted) ? converted : '';
}

// Extract chapter page image URLs from chapter HTML. Prefers lazy-load
// attributes and srcset over placeholder src, skips cover/logo/thumb images
// and tiny declared dimensions, dedupes, and sorts by data-index when present.
export function extractImageLinks(html, baseUrl, DOMParserImpl) {
    var Parser = DOMParserImpl || (typeof globalThis !== 'undefined' ? globalThis.DOMParser : undefined);
    if (typeof Parser !== 'function') throw new Error('DOMParser is not available');
    var doc = new Parser().parseFromString(String(html || ''), 'text/html');
    var found = [];
    var imgs = doc.querySelectorAll('img');
    Array.prototype.forEach.call(imgs, function (img) {
        var candidates = listImageSourceCandidates(img);
        var chosen = '';
        for (var i = 0; i < candidates.length; i++) {
            var u = resolveImageCandidate(candidates[i], baseUrl);
            if (!u) continue;
            if (!looksLikeChapterImage(img, u)) continue;
            chosen = u;
            break;
        }
        if (!chosen) return;
        var indexAttr = img.getAttribute('data-index');
        found.push({
            url: chosen,
            index: parseDataIndex(indexAttr),
            order: found.length
        });
    });

    if (found.length === 0) {
        var regex = /https?:\/\/[^"' <>]+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"' <>]*)?/gi;
        var matches = String(html || '').match(regex) || [];
        matches.forEach(function (m, i) {
            var u = resolveImageCandidate(m.replace(/&amp;/g, '&'), baseUrl);
            if (u && !/(thumb|icon|avatar|logo|sponsor|watermark|advert|banner|cover)/i.test(u)) {
                found.push({ url: u, index: NaN, order: i });
            }
        });
    }

    var seen = Object.create(null);
    var unique = found.filter(function (item) {
        if (seen[item.url]) return false;
        seen[item.url] = true;
        return true;
    });
    var anyIndexed = unique.some(function (item) { return Number.isFinite(item.index); });
    unique.sort(function (a, b) {
        if (anyIndexed) {
            var ai = Number.isFinite(a.index);
            var bi = Number.isFinite(b.index);
            if (ai && bi && a.index !== b.index) return a.index - b.index;
            if (ai !== bi) return ai ? -1 : 1;
        }
        var na = numericPart(a.url);
        var nb = numericPart(b.url);
        if (na !== nb) return na - nb;
        return a.order - b.order;
    });
    return unique.map(function (item) { return item.url; });
}
