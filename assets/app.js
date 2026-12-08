/* Baozi Downloader V4 — client logic.
 * Raw chapter images are fetched through the Cloudflare proxy with browser-style
 * headers and a separate referer; app credentials are never sent to image CDNs.
 * Banner templates, detection and cropping stay in the browser.
 */
'use strict';

(function () {
    // ============================================================
    // CONFIGURATION
    // ============================================================
    var PROXY = 'https://corsproxy.saputroagusdwi0.workers.dev';
    var PROXY_CHOICES = [
        'https://corsproxy.apptamvan12.workers.dev',
        'https://corsproxy.saputroagusdwi0.workers.dev'
    ];
    var MATCH_THRESHOLD = 0.58;
    var BANNER_HEIGHT = 200;
    var TEMPLATE_TIMEOUT_MS = 5000;
    var REQUEST_TIMEOUT_MS = 20000;
    var ALLOWED_THRESHOLDS = [0.50, 0.58, 0.70];
    var WIDTH_MATCH_TOLERANCE = 0.25;
    var MAX_IMAGES = 200;
    var IMAGE_CONCURRENCY = 3;
    var IMAGE_FETCH_DELAY_MS = 120;
    var MAX_ATTEMPTS = 3;
    var APP_REFERER = 'https://appgb.baozimh.com/';
    // Hard floor for a real chapter page. Anything smaller (cover, logo,
    // thumbnail, 1x1 placeholder) is dropped before we even fetch it, so
    // small junk from the CDN never reaches the ZIP.
    var MIN_IMAGE_WIDTH = 300;
    var MIN_IMAGE_HEIGHT = 400;
    var MAX_ASPECT_RATIO = 8;

    // Rotation check (2026-12): baozimh.com is the trusted core domain;
    // bzmgapp.com is kept as a fallback because its TLS certificate has
    // historically been incomplete. The old build tried bzmgapp first.
    var BAOZI_APP_HOSTS = [1, 2, 3].flatMap(function (n) {
        return ['baozimh.com', 'bzmgapp.com'].map(function (domain) {
            return 'appgb' + n + '.' + domain;
        });
    });
    var ALLOWED_CHAPTER_HOSTS = [
        'twmanga.com', 'www.twmanga.com',
        'app.baozimh.com', 'baozimh.com', 'www.baozimh.com'
    ].concat(BAOZI_APP_HOSTS);
    // Baozi rotates image hosts, so accept any subdomain of its trusted
    // registrable domains instead of a single frozen hostname.
    var IMAGE_HOST_SUFFIXES = ['baozimh.com', 'baozicdn.com', 'bzcdn.net'];
    var THEME_COLOR = { light: '#f1efec', dark: '#262322' };

    // ============================================================
    // STATE + DOM
    // ============================================================
    var templateMats = [];
    var opencvReady = false;
    var bannerReady = false;
    var bannerLoading = false;
    var isProcessing = false;
    var currentAbortController = null;
    var results = [];
    var activeFilter = 'all';
    var reportQuery = '';
    var lastModalTrigger = null;

    function $(id) { return document.getElementById(id); }
    var root = document.documentElement;
    var urlInput = $('chapterUrl');
    var downloadForm = $('downloadForm');
    var downloadBtn = $('downloadBtn');
    var resetBtn = $('resetBtn');
    var settingsBtn = $('settingsBtn');
    var progressFill = $('progressFill');
    var progressPct = $('progressPct');
    var progressTrack = $('progressTrack');
    var phaseLabel = $('phaseLabel');
    var logBox = $('logBox');
    var engineTag = $('engineTag');
    var engineTagText = $('engineTagText');
    var themeBtn = $('themeBtn');
    var progressBlock = $('progressBlock');
    var reportSection = $('reportSection');
    var reportWrap = $('reportWrap');
    var reportCount = $('reportCount');
    var reportSummary = $('reportSummary');
    var reportList = $('reportList');
    var reportSearch = $('reportSearch');
    var settingsModal = $('settingsModal');
    var reportModal = $('reportModal');

    // ============================================================
    // THEME (system default, explicit light/dark stored locally)
    // ============================================================
    function effectiveTheme() {
        if (root.dataset.theme === 'light' || root.dataset.theme === 'dark') return root.dataset.theme;
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    function applyTheme(theme) {
        if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
        else delete root.dataset.theme;
        try { localStorage.setItem('baozi_theme', theme); } catch (e) {}
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', THEME_COLOR[effectiveTheme()]);
    }
    themeBtn.addEventListener('click', function () {
        applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
    });
    if (window.matchMedia) {
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
            var meta = document.querySelector('meta[name="theme-color"]');
            if (meta && !root.dataset.theme) meta.setAttribute('content', THEME_COLOR[effectiveTheme()]);
        });
    }
    (function syncThemeColor() {
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta && !root.dataset.theme) meta.setAttribute('content', THEME_COLOR[effectiveTheme()]);
    })();

    // ============================================================
    // OPENCV LOADER (local first, CDN fallbacks)
    // ============================================================
    (function loadOpenCV() {
        var sources = [
            'opencv/opencv.js',
            'https://docs.opencv.org/4.8.0/opencv.js',
            'https://docs.opencv.org/4.7.0/opencv.js',
            'https://docs.opencv.org/4.6.0/opencv.js'
        ];
        var attempt = 0;
        function tryLoad(src) {
            var local = src.indexOf('http') !== 0;
            var script = document.createElement('script');
            script.async = true;
            script.src = src;
            var timer = setTimeout(function () { script.onerror(); }, local ? 8000 : 60000);
            script.onload = function () { clearTimeout(timer); onOpenCvLoaded(); };
            script.onerror = function () {
                clearTimeout(timer);
                if (script.parentNode) script.parentNode.removeChild(script);
                attempt++;
                if (attempt < sources.length) tryLoad(sources[attempt]);
                else onOpenCvFailed();
            };
            document.head.appendChild(script);
        }
        tryLoad(sources[0]);
    })();

    function onOpenCvLoaded() {
        log('OpenCV.js dimuat, menyiapkan templat…');
        function usable() {
            try { var m = new cv.Mat(); m.delete(); return true; } catch (e) { return false; }
        }
        if (typeof cv !== 'undefined' && cv.onRuntimeInitialized !== undefined && !opencvReady) {
            cv.onRuntimeInitialized = function () {
                opencvReady = true;
                log('OpenCV siap.', 'ok');
                loadBannerReferences();
            };
        }
        var tries = 0;
        var timer = setInterval(function () {
            if (typeof cv !== 'undefined' && cv.Mat && usable()) {
                clearInterval(timer);
                if (!opencvReady) { opencvReady = true; log('OpenCV siap.', 'ok'); loadBannerReferences(); }
            } else if (++tries > 200) {
                clearInterval(timer);
                onOpenCvFailed();
            }
        }, 100);
    }
    function onOpenCvFailed() {
        log('Gagal memuat OpenCV dari semua sumber. Periksa koneksi internet.', 'err');
        engineTagText.textContent = 'OpenCV: error';
        engineTag.classList.remove('ready');
        engineTag.classList.add('error');
    }

    // ============================================================
    // HELPERS
    // ============================================================
    function log(message, kind) {
        var line = document.createElement('span');
        if (kind === 'err' || kind === 'warn' || kind === 'ok') line.className = 'log-' + kind;
        var prefix = kind === 'err' ? '! ' : kind === 'warn' ? '~ ' : '› ';
        line.textContent = prefix + message;
        logBox.appendChild(line);
        logBox.appendChild(document.createElement('br'));
        logBox.scrollTop = logBox.scrollHeight;
    }
    // The progress bar only exists while a download is actually running.
    function setProgress(pct, phase) {
        var value = Math.max(0, Math.min(100, pct));
        progressFill.style.width = value + '%';
        progressPct.textContent = Math.round(value) + '%';
        progressTrack.setAttribute('aria-valuenow', String(Math.round(value)));
        if (phase) phaseLabel.textContent = phase;
    }
    function showProgress(visible) {
        progressBlock.hidden = !visible;
    }
    function updateDownloadBtn() {
        downloadBtn.disabled = !(bannerReady && navigator.onLine && !isProcessing);
    }
    function fmtBytes(n) {
        if (!Number.isFinite(n) || n <= 0) return '-';
        if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
        if (n > 1024) return (n / 1024).toFixed(0) + ' KB';
        return n + ' B';
    }
    function fmtScore(v) { return Number.isFinite(v) ? v.toFixed(3) : '-'; }
    function clamp01(v) { return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0; }
    function delay(ms, signal) {
        return new Promise(function (resolve, reject) {
            if (signal && signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
            var timer = setTimeout(function () { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
            function onAbort() { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
        });
    }
    function withTimeout(signal, ms) {
        var controller = new AbortController();
        var timedOut = false;
        var timer = setTimeout(function () { timedOut = true; controller.abort(); }, ms);
        function relay() { controller.abort(); }
        if (signal) {
            if (signal.aborted) controller.abort();
            else signal.addEventListener('abort', relay, { once: true });
        }
        return {
            signal: controller.signal,
            didTimeout: function () { return timedOut; },
            cancel: function () {
                clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', relay);
            }
        };
    }
    function sanitizeFilename(name) {
        if (!name) return 'baozi_chapter';
        var clean = name.replace(/[\\/*?:"<>|]/g, '').trim().substring(0, 200);
        if (!clean) return 'baozi_chapter';
        if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(clean.split('.')[0])) clean = '_' + clean;
        return clean;
    }
    function formatTimestamp() {
        var parts = new Intl.DateTimeFormat('id-ID', {
            timeZone: 'Asia/Jakarta', day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: false
        }).formatToParts(new Date());
        function get(type) {
            var found = parts.find(function (p) { return p.type === type; });
            return found ? found.value : '';
        }
        return get('day') + '-' + get('month') + '-' + get('year') + ' | ' + get('hour') + '.' + get('minute') + ' WIB';
    }
    function normalizeThreshold(v) {
        if (!Number.isFinite(v)) return 0.58;
        return ALLOWED_THRESHOLDS.reduce(function (closest, current) {
            return Math.abs(current - v) < Math.abs(closest - v) ? current : closest;
        }, ALLOWED_THRESHOLDS[0]);
    }
    function safeDelete(mat) {
        try { if (mat && typeof mat.delete === 'function') mat.delete(); } catch (e) {}
    }
    function deleteTemplateMats() {
        templateMats.forEach(function (t) {
            safeDelete(t.raw); safeDelete(t.gray); safeDelete(t.edge);
            safeDelete(t.mask); safeDelete(t.dark);
        });
        templateMats = [];
    }
    function extensionFromUrl(u) {
        try {
            var path = new URL(u).pathname;
            var match = path.match(/\.([a-z0-9]+)$/i);
            if (!match) return 'jpg';
            var ext = match[1].toLowerCase();
            return ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'].indexOf(ext) >= 0 ? ext : 'jpg';
        } catch (e) { return 'jpg'; }
    }
    function pageName(i, ext) { return String(i + 1).padStart(3, '0') + '.' + ext; }

    // ============================================================
    // NETWORK STATE + PROXY PROBE
    // ============================================================
    function updateOnlineStatus() {
        if (navigator.onLine) {
            if (bannerReady && !isProcessing) downloadBtn.disabled = false;
            if (!window._wasOnline) { log('Koneksi internet kembali.'); window._wasOnline = true; }
        } else {
            downloadBtn.disabled = true;
            if (window._wasOnline !== false) { log('Tidak ada koneksi internet.', 'err'); window._wasOnline = false; }
        }
        updateDownloadBtn();
    }
    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);

    async function checkRealConnection(timeoutMs) {
        var controller = new AbortController();
        var timer = setTimeout(function () { controller.abort(); }, timeoutMs || 8000);
        try {
            // no-cors: an opaque response still resolves when the proxy is up,
            // including from origins that are not on the worker allowlist.
            await fetch(PROXY, { method: 'GET', mode: 'no-cors', cache: 'no-store', signal: controller.signal });
            return true;
        } catch (e) { return false; }
        finally { clearTimeout(timer); }
    }
    function reportEndpoint() { return PROXY.replace(/\/$/, '') + '/report'; }

    // ============================================================
    // OPENCV UTILITIES + BANNER TEMPLATES
    // ============================================================
    function imgToCanvas(img, crop) {
        var canvas = document.createElement('canvas');
        var ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (crop) {
            canvas.width = crop.sw; canvas.height = crop.sh;
            ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.sw, crop.sh);
        } else {
            canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
            ctx.drawImage(img, 0, 0);
        }
        return canvas;
    }
    function canvasToGrayMat(canvas) {
        var rgba = cv.imread(canvas);
        var gray = new cv.Mat();
        try { cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY); }
        finally { safeDelete(rgba); }
        return gray;
    }
    function preprocessTemplate(grayMat, targetWidth, targetHeight) {
        var raw = new cv.Mat(), equalized = new cv.Mat(), blurred = new cv.Mat(), edge = new cv.Mat();
        cv.resize(grayMat, raw, new cv.Size(targetWidth, targetHeight), 0, 0, cv.INTER_AREA);
        cv.equalizeHist(raw, equalized);
        cv.GaussianBlur(equalized, blurred, new cv.Size(3, 3), 0, 0, cv.BORDER_DEFAULT);
        cv.Canny(blurred, edge, 45, 135);
        var dark = createDarkMask(raw);
        blurred.delete();
        return { raw: raw, gray: equalized, edge: edge, dark: dark };
    }
    function createTemplateMask(rawMat) {
        var mask = new cv.Mat();
        var kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
        cv.threshold(rawMat, mask, 246, 255, cv.THRESH_BINARY_INV);
        cv.dilate(mask, mask, kernel);
        kernel.delete();
        return mask;
    }
    function createDarkMask(rawMat) {
        var dark = new cv.Mat();
        var kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
        cv.threshold(rawMat, dark, 135, 255, cv.THRESH_BINARY_INV);
        cv.morphologyEx(dark, dark, cv.MORPH_OPEN, kernel);
        cv.dilate(dark, dark, kernel);
        kernel.delete();
        return dark;
    }
    function getMatVariance(grayMat) {
        var mean = new cv.Mat(), std = new cv.Mat();
        cv.meanStdDev(grayMat, mean, std);
        var stdVal = std.doubleAt(0, 0) || 0;
        mean.delete(); std.delete();
        return stdVal * stdVal;
    }
    function matchSameSize(src, templ) {
        var result = new cv.Mat();
        cv.matchTemplate(src, templ, result, cv.TM_CCOEFF_NORMED);
        var mm = cv.minMaxLoc(result);
        result.delete();
        return clamp01(mm.maxVal);
    }
    function meanAbsSimilarity(src, templ) {
        var diff = new cv.Mat();
        cv.absdiff(src, templ, diff);
        var mean = cv.mean(diff)[0] || 255;
        diff.delete();
        return clamp01(1 - (mean / 255));
    }
    function maskedMeanAbsSimilarity(src, templ, mask) {
        var diff = new cv.Mat();
        cv.absdiff(src, templ, diff);
        var mean = cv.mean(diff, mask)[0] || 255;
        diff.delete();
        return clamp01(1 - (mean / 255));
    }
    function darkMaskSimilarity(regionDark, templateDark, regionDarkPixels, templateDarkPixels) {
        if (!regionDarkPixels || !templateDarkPixels) return 0;
        var intersection = new cv.Mat(), union = new cv.Mat();
        cv.bitwise_and(regionDark, templateDark, intersection);
        cv.bitwise_or(regionDark, templateDark, union);
        var interCount = cv.countNonZero(intersection);
        var unionCount = cv.countNonZero(union);
        intersection.delete(); union.delete();
        var recall = interCount / templateDarkPixels;
        var precision = interCount / regionDarkPixels;
        var iou = unionCount ? interCount / unionCount : 0;
        var f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;
        return clamp01((f1 * 0.75) + (iou * 0.25));
    }
    function waitForTemplateImage(img) {
        return new Promise(function (resolve) {
            if (img.complete && img.naturalWidth > 0) { resolve(img); return; }
            var done = false;
            function finish(value) {
                if (done) return;
                done = true;
                img.onload = null; img.onerror = null;
                resolve(value);
            }
            var timer = setTimeout(function () { finish(null); }, TEMPLATE_TIMEOUT_MS);
            img.onload = function () { clearTimeout(timer); finish(img.naturalWidth > 0 ? img : null); };
            img.onerror = function () { clearTimeout(timer); finish(null); };
        });
    }

    async function loadBannerReferences() {
        if (!opencvReady || bannerLoading) return;
        bannerLoading = true;
        log('Memuat templat banner…');
        var imgs = ['banner690', 'banner800', 'banner1280', 'banner2000']
            .map(function (id) { return $(id); }).filter(Boolean);
        try {
            var loaded = (await Promise.all(imgs.map(waitForTemplateImage))).filter(Boolean);
            deleteTemplateMats();
            loaded.forEach(function (img) {
                if (!img.naturalWidth || !img.naturalHeight) return;
                var grayRaw = null, normalized = null, mask = null;
                try {
                    grayRaw = canvasToGrayMat(imgToCanvas(img));
                    var width = img.naturalWidth;
                    var height = img.naturalHeight || BANNER_HEIGHT;
                    normalized = preprocessTemplate(grayRaw, width, height);
                    mask = createTemplateMask(normalized.raw);
                    var maskPixels = cv.countNonZero(mask);
                    var edgePixels = cv.countNonZero(normalized.edge);
                    var darkPixels = cv.countNonZero(normalized.dark);
                    safeDelete(grayRaw); grayRaw = null;
                    if (maskPixels < 250) {
                        safeDelete(normalized.raw); safeDelete(normalized.gray);
                        safeDelete(normalized.edge); safeDelete(normalized.dark);
                        safeDelete(mask);
                        return;
                    }
                    templateMats.push({
                        id: img.id, width: width, height: height,
                        maskPixels: maskPixels, edgePixels: edgePixels, darkPixels: darkPixels,
                        raw: normalized.raw, gray: normalized.gray,
                        edge: normalized.edge, dark: normalized.dark, mask: mask
                    });
                    normalized = null; mask = null;
                } catch (err) {
                    log('Templat ' + (img.id || '') + ' gagal: ' + err.message, 'err');
                    if (normalized) {
                        safeDelete(normalized.raw); safeDelete(normalized.gray);
                        safeDelete(normalized.edge); safeDelete(normalized.dark);
                    }
                    safeDelete(mask); safeDelete(grayRaw);
                }
            });
            bannerReady = templateMats.length > 0;
            if (!bannerReady) throw new Error('Tidak ada templat banner yang termuat.');
            var dims = templateMats.map(function (t) { return t.width + '×' + t.height; }).join(', ');
            log('Siap. ' + templateMats.length + ' templat: ' + dims + '.', 'ok');
            engineTagText.textContent = 'OpenCV: ready (' + templateMats.length + ')';
            engineTag.classList.add('ready');
            engineTag.classList.remove('error');
        } catch (err) {
            deleteTemplateMats();
            bannerReady = false;
            engineTagText.textContent = 'OpenCV: error';
            engineTag.classList.add('error');
            engineTag.classList.remove('ready');
            log('Gagal memuat templat banner: ' + (err.message || String(err)), 'err');
        } finally {
            bannerLoading = false;
            updateDownloadBtn();
        }
    }

    // ============================================================
    // BANNER DETECTION (unchanged algorithm, clearer diagnostics)
    // ============================================================
    function detectFullImageBanner(grayMat, imgWidth, imgHeight) {
        if (imgHeight > 250 || imgHeight < 150 || imgWidth < 300) {
            return { isBanner: false, score: 0, confidence: 'none', reason: 'size' };
        }
        var h = imgHeight, w = imgWidth;
        var bgMask = new cv.Mat();
        try { cv.threshold(grayMat, bgMask, 245, 255, cv.THRESH_BINARY); }
        catch (e) { safeDelete(bgMask); return { isBanner: false, score: 0, confidence: 'none', reason: 'threshold_fail' }; }
        var whiteRatio = cv.countNonZero(bgMask) / (w * h);
        safeDelete(bgMask);
        if (whiteRatio < 0.80 || whiteRatio > 0.99) {
            return { isBanner: false, score: 0, confidence: 'none', reason: 'white_ratio' };
        }
        var halfW = Math.floor(w / 2);
        var leftHalf = grayMat.roi(new cv.Rect(0, 0, halfW, h));
        var rightHalf = grayMat.roi(new cv.Rect(w - halfW, 0, halfW, h));
        var flippedRight = new cv.Mat(), symDiff = new cv.Mat();
        var symmetryScore = 0;
        try {
            cv.flip(rightHalf, flippedRight, 1);
            cv.absdiff(leftHalf, flippedRight, symDiff);
            symmetryScore = clamp01(1 - ((cv.mean(symDiff)[0] || 255) / 255));
        } finally {
            safeDelete(leftHalf); safeDelete(rightHalf);
            safeDelete(flippedRight); safeDelete(symDiff);
        }
        if (symmetryScore < 0.30) {
            return { isBanner: false, score: 0, confidence: 'none', reason: 'asymmetric' };
        }
        var thirdH = Math.floor(h / 3);
        var zones = [{ y: 0, label: 'top' }, { y: thirdH, label: 'mid' }, { y: 2 * thirdH, label: 'bot' }];
        var validZones = 0;
        zones.forEach(function (z) {
            var zone = grayMat.roi(new cv.Rect(0, z.y, w, thirdH));
            var mask = new cv.Mat();
            try {
                cv.threshold(zone, mask, z.label === 'top' ? 240 : 140, 255, cv.THRESH_BINARY_INV);
                var ratio = cv.countNonZero(mask) / (w * thirdH);
                if (z.label === 'top' && ratio >= 0.01 && ratio <= 0.15) validZones++;
                if (z.label === 'mid' && ratio >= 0.02 && ratio <= 0.20) validZones++;
                if (z.label === 'bot' && ratio >= 0.01 && ratio <= 0.15) validZones++;
            } finally { safeDelete(mask); safeDelete(zone); }
        });
        if (validZones < 3) {
            return { isBanner: false, score: 0, confidence: 'none', reason: 'content_distribution' };
        }
        var centerW = Math.floor(w * 0.5), edgeW = Math.floor(w * 0.25);
        var centerX = Math.floor((w - centerW) / 2);
        var centerZone = grayMat.roi(new cv.Rect(centerX, 0, centerW, h));
        var leftEdgeZone = grayMat.roi(new cv.Rect(0, 0, edgeW, h));
        var rightEdgeZone = grayMat.roi(new cv.Rect(w - edgeW, 0, edgeW, h));
        var cMask = new cv.Mat(), lMask = new cv.Mat(), rMask = new cv.Mat();
        var centerContent = 0, leftEdgeContent = 1, rightEdgeContent = 1;
        try {
            cv.threshold(centerZone, cMask, 240, 255, cv.THRESH_BINARY_INV);
            cv.threshold(leftEdgeZone, lMask, 240, 255, cv.THRESH_BINARY_INV);
            cv.threshold(rightEdgeZone, rMask, 240, 255, cv.THRESH_BINARY_INV);
            centerContent = cv.countNonZero(cMask) / (centerW * h);
            leftEdgeContent = cv.countNonZero(lMask) / (edgeW * h);
            rightEdgeContent = cv.countNonZero(rMask) / (edgeW * h);
        } finally {
            safeDelete(cMask); safeDelete(lMask); safeDelete(rMask);
            safeDelete(centerZone); safeDelete(leftEdgeZone); safeDelete(rightEdgeZone);
        }
        var edgesEmpty = leftEdgeContent < 0.05 && rightEdgeContent < 0.05;
        var centerHasContent = centerContent > 0.03;
        if (!edgesEmpty || !centerHasContent) {
            return { isBanner: false, score: 0, confidence: 'none', reason: 'not_centered' };
        }
        var score = clamp01((whiteRatio * 0.25) + (symmetryScore * 0.20) + 0.50 + (edgesEmpty ? 0.05 : 0));
        return {
            isBanner: score >= 0.75, score: score,
            confidence: score >= 0.85 ? 'high' : score >= 0.75 ? 'medium' : 'low',
            details: { whiteRatio: whiteRatio, symmetryScore: symmetryScore, centerContent: centerContent }
        };
    }

    function getRegionData(img, regionType) {
        var w = img.naturalWidth, h = img.naturalHeight;
        if (h <= BANNER_HEIGHT) return null;
        var sy = regionType === 'top' ? 0 : h - BANNER_HEIGHT;
        var grayRaw = canvasToGrayMat(imgToCanvas(img, { sx: 0, sy: sy, sw: w, sh: BANNER_HEIGHT }));
        var blurred = null, edge = null, dark = null;
        try {
            var variance = getMatVariance(grayRaw);
            edge = new cv.Mat(); blurred = new cv.Mat();
            cv.GaussianBlur(grayRaw, blurred, new cv.Size(3, 3), 0, 0, cv.BORDER_DEFAULT);
            cv.Canny(blurred, edge, 45, 135);
            dark = createDarkMask(grayRaw);
            var edgePixels = cv.countNonZero(edge);
            var darkPixels = cv.countNonZero(dark);
            safeDelete(blurred); blurred = null;
            return { cropHeight: BANNER_HEIGHT, variance: variance, edgePixels: edgePixels, darkPixels: darkPixels, raw: grayRaw, edge: edge, dark: dark, width: w };
        } catch (e) {
            safeDelete(grayRaw); safeDelete(edge); safeDelete(dark); safeDelete(blurred);
            return null;
        }
    }

    function scoreRegionWithTemplates(region) {
        var best = { score: 0, grayScore: 0, edgeScore: 0, diffScore: 0, maskScore: 0, darkScore: 0, structureScore: 0, templateId: '-', method: '-', widthDiff: Infinity };
        templateMats.forEach(function (tmpl) {
            var widthDiff = Math.abs(region.width - tmpl.width) / region.width;
            var widthConfidence = widthDiff <= WIDTH_MATCH_TOLERANCE ? 1.0 : widthDiff <= 0.50 ? 0.7 : 0.4;
            var resizedRaw = new cv.Mat(), resizedGray = new cv.Mat(), resizedEdge = new cv.Mat(), resizedDark = new cv.Mat();
            var maskScore = 0, grayScore = 0, diffScore = 0, edgeScore = 0, darkScore = 0;
            try {
                cv.resize(region.raw, resizedRaw, new cv.Size(tmpl.width, tmpl.height), 0, 0, cv.INTER_AREA);
                cv.equalizeHist(resizedRaw, resizedGray);
                cv.resize(region.edge, resizedEdge, new cv.Size(tmpl.width, tmpl.height), 0, 0, cv.INTER_NEAREST);
                cv.resize(region.dark, resizedDark, new cv.Size(tmpl.width, tmpl.height), 0, 0, cv.INTER_NEAREST);
                maskScore = maskedMeanAbsSimilarity(resizedRaw, tmpl.raw, tmpl.mask);
                grayScore = matchSameSize(resizedGray, tmpl.gray);
                diffScore = meanAbsSimilarity(resizedRaw, tmpl.raw);
                if (region.edgePixels > 60 && tmpl.edgePixels > 60) edgeScore = matchSameSize(resizedEdge, tmpl.edge);
                if (region.darkPixels > 20 && tmpl.darkPixels > 20) darkScore = darkMaskSimilarity(resizedDark, tmpl.dark, region.darkPixels, tmpl.darkPixels);
            } finally {
                safeDelete(resizedRaw); safeDelete(resizedGray); safeDelete(resizedEdge); safeDelete(resizedDark);
            }
            var structureScore = Math.max(grayScore, edgeScore, darkScore);
            var combined = clamp01((maskScore * 0.25) + (grayScore * 0.30) + (edgeScore * 0.18) + (darkScore * 0.25) + (diffScore * 0.02));
            var adjusted = combined * widthConfidence;
            if (adjusted > best.score) {
                best = {
                    score: adjusted, grayScore: grayScore, edgeScore: edgeScore, diffScore: diffScore,
                    maskScore: maskScore, darkScore: darkScore, structureScore: structureScore,
                    templateId: tmpl.id, method: widthDiff <= WIDTH_MATCH_TOLERANCE ? 'width-match' : 'width-scaled', widthDiff: widthDiff
                };
            }
        });
        return best;
    }

    function checkBannerRegion(img, regionType) {
        var h = img.naturalHeight, w = img.naturalWidth;
        if (h <= 250) {
            var grayFull = canvasToGrayMat(imgToCanvas(img));
            var result = detectFullImageBanner(grayFull, w, h);
            safeDelete(grayFull);
            return {
                isBanner: result.isBanner, isFullImageBanner: true, score: result.score, maxVal: result.score,
                cropHeight: h, confidence: result.confidence, method: 'full-image',
                templateId: '-', reason: result.reason || ''
            };
        }
        if (h <= BANNER_HEIGHT) {
            return { isBanner: false, score: 0, maxVal: 0, cropHeight: BANNER_HEIGHT, variance: 0, confidence: 'none' };
        }
        var region = getRegionData(img, regionType);
        if (!region) return { isBanner: false, score: 0, maxVal: 0, cropHeight: BANNER_HEIGHT, variance: 0, confidence: 'none' };
        try {
            var best = scoreRegionWithTemplates(region);
            var hasShapeEvidence = best.grayScore >= 0.30 || best.edgeScore >= 0.18 || best.darkScore >= 0.28;
            var widthAcceptable = best.widthDiff <= 0.50;
            var strongTextEvidence = best.darkScore >= 0.42 && (best.grayScore >= 0.22 || best.edgeScore >= 0.12 || best.maskScore >= 0.88);
            var veryHighTemplateEvidence = best.maskScore >= 0.93 && best.grayScore >= 0.45;
            var normalMatch = best.score >= MATCH_THRESHOLD && hasShapeEvidence && widthAcceptable;
            var isBanner = normalMatch || strongTextEvidence || veryHighTemplateEvidence;
            var confidence = best.score >= 0.78 && hasShapeEvidence && widthAcceptable ? 'high' : isBanner ? 'medium' : 'low';
            return {
                isBanner: isBanner, isFullImageBanner: false, score: best.score, maxVal: best.score,
                grayScore: best.grayScore, edgeScore: best.edgeScore, diffScore: best.diffScore,
                maskScore: best.maskScore, darkScore: best.darkScore, structureScore: best.structureScore,
                cropHeight: BANNER_HEIGHT, variance: region.variance,
                edgePixels: region.edgePixels, darkPixels: region.darkPixels,
                templateId: best.templateId, widthDiff: best.widthDiff, method: best.method, confidence: confidence
            };
        } finally {
            safeDelete(region.raw); safeDelete(region.edge); safeDelete(region.dark);
        }
    }

    function cropCanvas(source, cutTop, cutBottom) {
        var w = source.naturalWidth || source.width;
        var h = source.naturalHeight || source.height;
        var top = Math.max(0, Math.min(cutTop, h - 1));
        var bottom = Math.max(0, Math.min(cutBottom, h - 1 - top));
        var canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h - top - bottom;
        var ctx = canvas.getContext('2d');
        ctx.drawImage(source, 0, top, w, canvas.height, 0, 0, w, canvas.height);
        return canvas;
    }
    function canvasToJpeg(canvas) {
        return new Promise(function (resolve) { canvas.toBlob(resolve, 'image/jpeg', 0.94); });
    }
    // Crop both edges in one pass when both banners were detected, so a page
    // with a header AND a footer no longer keeps one of them.
    async function cropBanners(img, cutTop, cutBottom) {
        var canvas = cropCanvas(img, cutTop, cutBottom);
        return canvasToJpeg(canvas);
    }

    // ============================================================
    // RAW IMAGE FETCH (Trial Fetch pattern: per-host headers, referer,
    // status/content-type checks, retries, CDN fallback, AVIF conversion)
    // ============================================================
    function convertChapterUrlCandidates(inputUrl) {
        var value = inputUrl.trim();
        if (!/^https?:\/\//i.test(value)) value = 'https://' + value;
        try {
            var urlObj = new URL(value);
            var host = urlObj.hostname;
            if (host === 'twmanga.com' || host === 'www.twmanga.com' || host === 'baozimh.com' || host === 'www.baozimh.com') {
                var match = urlObj.pathname.match(/^\/comic\/chapter\/([^/]+)\/([^/?#]+)\.html$/i);
                if (match) {
                    return BAOZI_APP_HOSTS.map(function (h) {
                        return 'https://' + h + '/baozimhapp/comic/chapter/' + match[1] + '/' + match[2] + '.html' + urlObj.search;
                    });
                }
            }
            return [value];
        } catch (e) { return [value]; }
    }
    function convertImageUrl(u) {
        return u.replace(/^https?:\/\/[\w.-]+\.(?:baozicdn\.com|bzcdn\.net)\/(.+)$/i, 'https://static-tw.baozimh.com/$1');
    }
    function originalWatermarkedUrl(u) {
        if (!/^https:\/\/static-tw\.baozimh\.com\//i.test(u)) return null;
        return u.replace(/^https:\/\/static-tw\.baozimh\.com\//i, 'https://s1.baozicdn.com/');
    }
    function isAllowedImageUrl(u) {
        try {
            var host = new URL(u).hostname.toLowerCase();
            return IMAGE_HOST_SUFFIXES.some(function (suffix) {
                return host === suffix || host.endsWith('.' + suffix);
            });
        } catch (e) { return false; }
    }
    function buildProxyUrl(targetUrl, referer) {
        var proxy = new URL(PROXY);
        proxy.searchParams.set('url', targetUrl);
        if (referer) proxy.searchParams.set('referer', referer);
        return proxy.toString();
    }
    async function fetchViaProxy(url, signal) {
        var target = new URL(url);
        if (ALLOWED_CHAPTER_HOSTS.indexOf(target.hostname) < 0) {
            throw new Error('URL tidak valid. Hanya domain Baozi/TWManga yang didukung (' + target.hostname + ' ditolak).');
        }
        var timed = withTimeout(signal, REQUEST_TIMEOUT_MS);
        try {
            var res = await fetch(buildProxyUrl(url, APP_REFERER), { signal: timed.signal, cache: 'no-store' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return await res.text();
        } catch (err) {
            if (signal && signal.aborted) throw err;
            if (timed.didTimeout()) throw new Error('Timeout saat menghubungi proxy');
            throw err;
        } finally { timed.cancel(); }
    }
    async function fetchChapterHtmlWithFallback(candidates, signal) {
        var lastErr;
        for (var i = 0; i < candidates.length; i++) {
            var url = candidates[i];
            try {
                var html = await fetchViaProxy(url, signal);
                return { html: html, url: url };
            } catch (err) {
                if (err.name === 'AbortError') throw err;
                lastErr = err;
                log('Host gagal (' + new URL(url).hostname + '): ' + err.message + ', coba host berikutnya…', 'warn');
            }
        }
        throw lastErr || new Error('Semua host gagal diakses.');
    }
    function extractChapterTitle(html) {
        try {
            var doc = new DOMParser().parseFromString(html, 'text/html');
            var title = doc.querySelector('span.title, .chapter-title, .comic-title, h1.title');
            if (title && title.textContent.trim()) return title.textContent.trim();
            title = doc.querySelector('title');
            if (title && title.textContent) return title.textContent.split(/[-|]/)[0].trim() || 'baozi_chapter';
            return 'baozi_chapter';
        } catch (e) { return 'baozi_chapter'; }
    }
    function numericPart(u) {
        var segment = u.split('/').pop().split('?')[0];
        var match = segment.match(/(\d+)/);
        return match ? parseInt(match[1], 10) : Infinity;
    }
    // Does a candidate look like a real chapter page rather than a cover,
    // logo, thumbnail, or placeholder? We read the declared dimensions
    // (data-w / data-h on the app's <img>) when present, otherwise we fall
    // back to the URL path and drop the obviously-small stuff.
    function looksLikeChapterImage(img, u) {
        if (/(thumb|icon|avatar|logo|sponsor|watermark|advert|banner|cover)/i.test(u)) return false;
        var dw = parseInt(img.getAttribute('data-w') || '', 10);
        var dh = parseInt(img.getAttribute('data-h') || '', 10);
        if (Number.isFinite(dw) && dw > 0 && dw < MIN_IMAGE_WIDTH) return false;
        if (Number.isFinite(dh) && dh > 0 && dh < MIN_IMAGE_HEIGHT) return false;
        if (Number.isFinite(dw) && Number.isFinite(dh) && dw > 0 && dh > 0 && Math.max(dw, dh) / Math.min(dw, dh) > MAX_ASPECT_RATIO) return false;
        return true;
    }
    function extractImageUrlsFromHtml(html, baseUrl) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var found = [];
        Array.prototype.forEach.call(doc.querySelectorAll('img'), function (img) {
            var src = img.getAttribute('data-src') || img.getAttribute('src') || img.getAttribute('data-original');
            if (!src) return;
            var u;
            try { u = new URL(src, baseUrl).href; } catch (e) { return; }
            u = convertImageUrl(u);
            if (!isAllowedImageUrl(u)) return;
            if (!looksLikeChapterImage(img, u)) return;
            var indexAttr = img.getAttribute('data-index');
            found.push({ url: u, index: indexAttr === null ? NaN : Number(indexAttr), order: found.length });
        });
        if (found.length === 0) {
            var regex = /https?:\/\/[^"' <>]+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"' <>]*)?/gi;
            var matches = html.match(regex) || [];
            matches.forEach(function (m, i) {
                var u = convertImageUrl(m);
                if (isAllowedImageUrl(u) && !/(thumb|icon|avatar|logo|sponsor|watermark|advert|banner|cover)/i.test(u)) {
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
        var allIndexed = unique.length > 0 && unique.every(function (item) { return Number.isFinite(item.index); });
        unique.sort(function (a, b) {
            if (allIndexed && a.index !== b.index) return a.index - b.index;
            var na = numericPart(a.url), nb = numericPart(b.url);
            if (na !== nb) return na - nb;
            return a.order - b.order;
        });
        return unique.map(function (item) { return item.url; });
    }
    // Second safety net: even after URL-level filtering, a page can still be
    // tiny (a placeholder that slipped through). Decode and drop small images
    // here, so nothing undersized ever reaches the ZIP.
    function isAcceptableImage(img) {
        if (img.naturalWidth < MIN_IMAGE_WIDTH) return false;
        if (img.naturalHeight < MIN_IMAGE_HEIGHT) return false;
        var ar = Math.max(img.naturalWidth, img.naturalHeight) / Math.max(1, Math.min(img.naturalWidth, img.naturalHeight));
        if (ar > MAX_ASPECT_RATIO) return false;
        return true;
    }

    async function isAvifBlob(blob) {
        if (blob.size < 12) return false;
        var bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
        var tag = String.fromCharCode.apply(null, Array.from(bytes.slice(4, 8)));
        var brand = String.fromCharCode.apply(null, Array.from(bytes.slice(8, 12)));
        return tag === 'ftyp' && (brand === 'avif' || brand === 'avis');
    }
    async function avifToJpeg(blob) {
        try {
            if (typeof createImageBitmap !== 'function') return null;
            var bitmap = await createImageBitmap(blob);
            var canvas = document.createElement('canvas');
            canvas.width = bitmap.width; canvas.height = bitmap.height;
            canvas.getContext('2d').drawImage(bitmap, 0, 0);
            if (bitmap.close) bitmap.close();
            return await canvasToJpeg(canvas);
        } catch (e) { return null; }
    }
    function decodeImage(blob) {
        return new Promise(function (resolve, reject) {
            var objectUrl = URL.createObjectURL(blob);
            var img = new Image();
            img.onload = function () {
                URL.revokeObjectURL(objectUrl);
                if (img.naturalWidth > 0 && img.naturalHeight > 0) resolve(img);
                else reject(new Error('Ukuran gambar tidak valid'));
            };
            img.onerror = function () { URL.revokeObjectURL(objectUrl); reject(new Error('Gagal membaca gambar')); };
            img.src = objectUrl;
        });
    }

    async function fetchRawImage(targetUrl, signal) {
        var candidates = [targetUrl];
        var fallback = originalWatermarkedUrl(targetUrl);
        if (fallback) candidates.push(fallback);
        var lastErr;
        for (var c = 0; c < candidates.length; c++) {
            var url = candidates[c];
            if (c > 0) log('CDN utama gagal, mencoba CDN cadangan…', 'warn');
            for (var attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
                var timed = withTimeout(signal, REQUEST_TIMEOUT_MS);
                try {
                    var res = await fetch(buildProxyUrl(url, APP_REFERER), { signal: timed.signal, cache: 'no-store' });
                    if (!res.ok) {
                        var detail = '';
                        var contentType = res.headers.get('content-type') || '';
                        try {
                            if (contentType.indexOf('application/json') >= 0) {
                                var body = await res.json();
                                detail = body.error || body.detail || '';
                            } else {
                                detail = (await res.text()).slice(0, 120);
                            }
                        } catch (e) {}
                        throw new Error('HTTP ' + res.status + (detail ? ' — ' + detail : ''));
                    }
                    var type = res.headers.get('content-type') || '';
                    if (type && !/^image\//i.test(type) && type.indexOf('octet-stream') < 0) {
                        if (res.body) { try { await res.body.cancel(); } catch (e) {} }
                        throw new Error('Bukan gambar (' + type + ')');
                    }
                    var blob = await res.blob();
                    if (blob.size < 100) throw new Error('File terlalu kecil');
                    var ext = extensionFromUrl(url);
                    if (await isAvifBlob(blob)) {
                        var jpeg = await avifToJpeg(blob);
                        if (jpeg) { blob = jpeg; ext = 'jpg'; }
                    }
                    return { blob: blob, ext: ext };
                } catch (err) {
                    if (signal && signal.aborted) throw err;
                    lastErr = timed.didTimeout() ? new Error('Timeout') : err;
                } finally { timed.cancel(); }
                if (attempt < MAX_ATTEMPTS) await delay(700 * attempt, signal);
            }
        }
        throw lastErr || new Error('Gagal mengunduh gambar');
    }

    function mapWithConcurrency(items, limit, worker) {
        var index = 0;
        async function run() {
            while (index < items.length) {
                var current = index++;
                await worker(items[current], current);
            }
        }
        var runners = [];
        for (var i = 0; i < Math.min(limit, items.length); i++) runners.push(run());
        return Promise.all(runners);
    }

    // ============================================================
    // REPORT (built with DOM APIs; no untrusted HTML)
    // ============================================================
    function statusKind(status) {
        return (status === 'top' || status === 'bottom') ? 'cut' : status;
    }
    function tagFor(status) {
        if (status === 'top') return 'ATAS';
        if (status === 'bottom') return 'BAWAH';
        if (status === 'keep') return 'UTUH';
        if (status === 'skip') return 'SKIP';
        return 'GAGAL';
    }
    function passFilter(r) {
        var kind = statusKind(r.status);
        if (activeFilter === 'cut' && kind !== 'cut') return false;
        if (activeFilter === 'keep' && kind !== 'keep') return false;
        if (activeFilter === 'fail' && !(kind === 'fail' || r.status === 'skip')) return false;
        if (reportQuery && String(r.name).toLowerCase().indexOf(reportQuery) < 0) return false;
        return true;
    }
    function renderReport() {
        var rows = results.filter(Boolean);
        if (rows.length === 0) {
            reportSection.hidden = true;
            reportCount.textContent = '0 halaman';
            reportList.replaceChildren();
            return;
        }
        reportSection.hidden = false;
        reportWrap.hidden = false;
        reportCount.textContent = rows.length + ' halaman';
        var counts = { total: rows.length, top: 0, bottom: 0, keep: 0, skip: 0, fail: 0 };
        rows.forEach(function (r) { if (counts[r.status] !== undefined) counts[r.status]++; });
        var cut = counts.top + counts.bottom;
        reportSummary.textContent = counts.total + ' halaman — ' + cut + ' dipotong (atas ' + counts.top + ' · bawah ' + counts.bottom + ') · ' +
            counts.keep + ' utuh · ' + counts.skip + ' dilewati · ' + counts.fail + ' gagal';
        document.querySelectorAll('.report-tools .chip').forEach(function (chip) {
            var filter = chip.dataset.f;
            var count = filter === 'all' ? counts.total : filter === 'cut' ? cut : filter === 'keep' ? counts.keep : (counts.fail + counts.skip);
            chip.textContent = chip.dataset.label + ' (' + count + ')';
            var pressed = filter === activeFilter;
            chip.setAttribute('aria-pressed', pressed ? 'true' : 'false');
            chip.classList.toggle('active', pressed);
        });
        var visible = rows.filter(passFilter);
        var fragment = document.createDocumentFragment();
        if (visible.length === 0) {
            var empty = document.createElement('div');
            empty.className = 'rep-empty';
            empty.textContent = 'Tidak ada yang cocok dengan filter atau pencarian.';
            fragment.appendChild(empty);
        }
        visible.forEach(function (r) {
            var kind = statusKind(r.status);
            var item = document.createElement('div');
            item.className = 'report-item';
            var row = document.createElement('button');
            row.type = 'button';
            row.className = 'report-row';
            row.setAttribute('aria-expanded', 'false');
            var detailId = 'detail-' + r.idx;
            row.setAttribute('aria-controls', detailId);
            var num = document.createElement('span');
            num.className = 'report-num';
            num.textContent = String(r.idx + 1).padStart(3, '0');
            var main = document.createElement('span');
            main.className = 'report-main';
            var name = document.createElement('span');
            name.className = 'report-name';
            name.textContent = r.name;
            var sub = document.createElement('span');
            sub.className = 'report-sub';
            sub.textContent = (r.w || '?') + '×' + (r.h || '?') + 'px · skor ' + fmtScore(r.topScore) + '/' + fmtScore(r.bottomScore);
            main.appendChild(name); main.appendChild(sub);
            var tag = document.createElement('span');
            tag.className = 'report-tag ' + (kind === 'cut' ? 'cut' : r.status === 'keep' ? 'keep' : r.status === 'skip' ? 'skip' : 'fail');
            tag.textContent = tagFor(r.status);
            row.appendChild(num); row.appendChild(main); row.appendChild(tag);
            var detail = document.createElement('div');
            detail.className = 'report-detail';
            detail.id = detailId;
            detail.hidden = true;
            var lines = [];
            var saved = (r.origSize || 0) - (r.finalSize || 0);
            lines.push('Ukuran: ' + fmtBytes(r.origSize) + ' → ' + fmtBytes(r.finalSize) + (saved > 0 ? ' (hemat ' + fmtBytes(saved) + ')' : ''));
            if (kind === 'cut') {
                lines.push('Hasil: ' + r.w + '×' + r.h + ' → ' + r.w + '×' + Math.max(0, (r.h || 0) - (r.cropTop || 0) - (r.cropBot || 0)) +
                    ' (potong atas ' + (r.cropTop || 0) + 'px, bawah ' + (r.cropBot || 0) + 'px)');
            }
            lines.push('Ambang: ' + MATCH_THRESHOLD);
            if (r.note) lines.push('Catatan: ' + r.note);
            lines.forEach(function (text) {
                var line = document.createElement('div');
                line.textContent = text;
                detail.appendChild(line);
            });
            row.addEventListener('click', function () {
                var open = !detail.hidden;
                detail.hidden = open;
                row.setAttribute('aria-expanded', open ? 'false' : 'true');
            });
            item.appendChild(row); item.appendChild(detail);
            fragment.appendChild(item);
        });
        reportList.replaceChildren(fragment);
    }

    // ============================================================
    // CORE DOWNLOAD
    // ============================================================
    async function downloadAndCrop(links, signal) {
        if (links.length > MAX_IMAGES) {
            log('Ditemukan ' + links.length + ' gambar, dibatasi ' + MAX_IMAGES + '.', 'warn');
            links = links.slice(0, MAX_IMAGES);
        }
        var zip = new JSZip();
        var counters = { top: 0, bottom: 0, skip: 0, keep: 0, fail: 0, both: 0 };
        var completed = 0;
        results = new Array(links.length);

        await mapWithConcurrency(links, IMAGE_CONCURRENCY, async function (url, i) {
            if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
            var ext = extensionFromUrl(url);
            var filename = pageName(i, ext);
            log('[' + (i + 1) + '/' + links.length + '] ' + filename);
            try {
                var raw = await fetchRawImage(url, signal);
                ext = raw.ext;
                filename = pageName(i, ext);
                var img = await decodeImage(raw.blob);
                var w = img.naturalWidth, h = img.naturalHeight;
                if (!isAcceptableImage(img)) {
                    counters.skip++;
                    log('   skip gambar kecil (' + w + '×' + h + ') — bukan halaman chapter', 'warn');
                    results[i] = { idx: i, name: filename, w: w, h: h, origSize: raw.blob.size || 0, finalSize: 0, status: 'skip', note: 'ukuran ' + w + '×' + h };
                    return;
                }
                var top = checkBannerRegion(img, 'top');
                var bottom = checkBannerRegion(img, 'bottom');
                var base = { idx: i, name: filename, w: w, h: h, origSize: raw.blob.size || 0, topScore: top.score, bottomScore: bottom.score };

                if (top.isFullImageBanner && top.isBanner) {
                    counters.skip++;
                    log('   skip banner penuh (' + top.confidence + ', skor ' + top.score.toFixed(3) + ')', 'warn');
                    results[i] = Object.assign({}, base, { finalSize: raw.blob.size || 0, status: 'skip', note: 'full-image ' + top.confidence });
                } else {
                    var cutTop = top.isBanner ? Math.min(top.cropHeight, BANNER_HEIGHT, Math.max(0, h - 1)) : 0;
                    var cutBot = bottom.isBanner ? Math.min(bottom.cropHeight, BANNER_HEIGHT, Math.max(0, h - 1 - cutTop)) : 0;
                    var finalBlob, status, note;
                    if (cutTop || cutBot) {
                        finalBlob = await cropBanners(img, cutTop, cutBot);
                        if (cutTop && cutBot) {
                            counters.both++;
                            status = top.score >= bottom.score ? 'top' : 'bottom';
                            note = 'atas+bawah (atas ' + top.score.toFixed(3) + ', bawah ' + bottom.score.toFixed(3) + ')';
                        } else if (cutTop) {
                            status = 'top';
                            note = 'skor ' + top.score.toFixed(3) + ' ' + top.confidence;
                        } else {
                            status = 'bottom';
                            note = 'skor ' + bottom.score.toFixed(3) + ' ' + bottom.confidence;
                        }
                        if (status === 'top') counters.top++; else counters.bottom++;
                        ext = 'jpg';
                        filename = pageName(i, 'jpg');
                        log('   potong ' + (cutTop && cutBot ? 'atas+bawah' : status === 'top' ? 'atas' : 'bawah') +
                            ' (' + note + ')', 'warn');
                    } else {
                        finalBlob = raw.blob;
                        status = 'keep';
                        note = 'di bawah ambang ' + MATCH_THRESHOLD;
                        counters.keep++;
                        log('   utuh (atas ' + top.score.toFixed(3) + ', bawah ' + bottom.score.toFixed(3) + ')', 'ok');
                    }
                    results[i] = Object.assign({}, base, {
                        finalSize: finalBlob ? finalBlob.size || 0 : 0, status: status, note: note,
                        cropTop: cutTop, cropBot: cutBot
                    });
                    if (finalBlob) zip.file(filename, finalBlob);
                    results[i].name = filename;
                }
            } catch (err) {
                if (err.name === 'AbortError') throw err;
                counters.fail++;
                log('   gagal: ' + err.message, 'err');
                results[i] = { idx: i, name: filename, w: 0, h: 0, origSize: 0, finalSize: 0, status: 'fail', topScore: NaN, bottomScore: NaN, note: err.message };
            } finally {
                completed++;
                setProgress((completed / links.length) * 90, 'Unduh ' + completed + '/' + links.length);
                renderReport();
            }
            if (IMAGE_FETCH_DELAY_MS > 0) await delay(IMAGE_FETCH_DELAY_MS, signal);
        });

        log('Selesai: ' + (links.length - counters.fail - counters.skip) + ' tersimpan (atas ' + counters.top + ', bawah ' + counters.bottom +
            ', kedua sisi ' + counters.both + ', dilewati ' + counters.skip + ', utuh ' + counters.keep + ', gagal ' + counters.fail + ')', 'ok');
        if (completed - counters.fail - counters.skip === 0) return null;
        log('Menyusun ZIP…');
        setProgress(95, 'Menyusun ZIP…');
        return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } },
            function (metadata) { setProgress(90 + metadata.percent * 0.1, 'Menyusun ZIP…'); });
    }

    async function startDownload(event) {
        if (event) event.preventDefault();
        if (!navigator.onLine) { alert('Tidak ada koneksi internet.'); return; }
        var rawUrl = urlInput.value.trim();
        if (!rawUrl) {
            urlInput.classList.remove('shake');
            void urlInput.offsetWidth;
            urlInput.classList.add('shake');
            urlInput.focus();
            log('Tempel URL chapter dulu.', 'warn');
            return;
        }
        if (!bannerReady) { alert('Templat OpenCV belum siap.'); return; }
        if (isProcessing) return;

        isProcessing = true;
        currentAbortController = new AbortController();
        results = [];
        renderReport();
        downloadBtn.disabled = true;
        downloadBtn.setAttribute('aria-busy', 'true');
        downloadBtn.classList.add('loading');
        setResetButtonLabel(true);
        logBox.textContent = '';
        showProgress(true);
        setProgress(2, 'Menghubungi proxy…');
        urlInput.disabled = true;

        log('Memeriksa koneksi…');
        if (!await checkRealConnection()) {
            log('Proxy tidak terjangkau. Coba ganti Proxy 1/2 atau periksa koneksi.', 'err');
            isProcessing = false;
            downloadBtn.classList.remove('loading');
            downloadBtn.removeAttribute('aria-busy');
            setResetButtonLabel(false);
            showProgress(false);
            urlInput.disabled = false;
            updateDownloadBtn();
            return;
        }

        try {
            var candidates = convertChapterUrlCandidates(rawUrl);
            log('Mengambil data chapter…');
            var fetched = await fetchChapterHtmlWithFallback(candidates, currentAbortController.signal);
            log('Data chapter diterima');
            var chapterTitle = extractChapterTitle(fetched.html);
            log('Judul: "' + chapterTitle + '"');
            var imageLinks = extractImageUrlsFromHtml(fetched.html, fetched.url);
            log(imageLinks.length + ' gambar ditemukan');
            if (imageLinks.length === 0) throw new Error('Tidak ada gambar yang ditemukan.');
            var zipBlob = await downloadAndCrop(imageLinks, currentAbortController.signal);
            if (!zipBlob) throw new Error('Tidak ada gambar yang berhasil diunduh.');
            var zipName = sanitizeFilename(chapterTitle) + '.zip';
            var anchor = document.createElement('a');
            anchor.href = URL.createObjectURL(zipBlob);
            anchor.download = zipName;
            anchor.click();
            setTimeout(function () { URL.revokeObjectURL(anchor.href); }, 1000);
            log('ZIP tersimpan sebagai "' + zipName + '"', 'ok');
            setProgress(100, 'Selesai');
        } catch (err) {
            if (err.name === 'AbortError') log('Unduhan dibatalkan.', 'err');
            else log('Error: ' + err.message, 'err');
        } finally {
            isProcessing = false;
            currentAbortController = null;
            downloadBtn.classList.remove('loading');
            downloadBtn.removeAttribute('aria-busy');
            setResetButtonLabel(false);
            urlInput.disabled = false;
            updateDownloadBtn();
        }
    }

    function resetUI() {
        if (isProcessing) {
            if (currentAbortController) currentAbortController.abort();
            log('Membatalkan…', 'warn');
            return;
        }
        urlInput.value = '';
        results = [];
        renderReport();
        showProgress(false);
        setProgress(0, 'Progres');
        logBox.textContent = 'Siap. Tempel URL chapter lalu pilih Unduh Chapter.';
        downloadBtn.classList.remove('loading');
        downloadBtn.removeAttribute('aria-busy');
        setResetButtonLabel(false);
        updateDownloadBtn();
        urlInput.focus();
    }
    function setResetButtonLabel(cancelling) {
        var label = resetBtn.querySelector('.reset-label');
        var undoIcon = resetBtn.querySelector('.reset-icon');
        var cancelIcon = resetBtn.querySelector('.cancel-icon');
        label.textContent = cancelling ? 'Batal' : 'Reset';
        undoIcon.hidden = cancelling;
        cancelIcon.hidden = !cancelling;
        resetBtn.title = cancelling ? 'Batalkan unduhan berjalan' : '';
    }

    // ============================================================
    // SETTINGS + REPORT FORM
    // ============================================================
    function loadSavedSettings() {
        try {
            var savedProxy = localStorage.getItem('baozi_proxy');
            var savedThreshold = localStorage.getItem('baozi_opencv_threshold');
            if (savedProxy && PROXY_CHOICES.indexOf(savedProxy) >= 0) PROXY = savedProxy;
            if (savedThreshold) MATCH_THRESHOLD = normalizeThreshold(parseFloat(savedThreshold));
        } catch (e) {}
        syncSettingsControls();
    }
    function syncSettingsControls() {
        document.querySelectorAll('input[name="proxyChoice"]').forEach(function (radio) {
            radio.checked = radio.value === PROXY;
        });
        $('sensitivitySelect').value = String(MATCH_THRESHOLD);
    }
    function applySettingsFromModal() {
        var selected = document.querySelector('input[name="proxyChoice"]:checked');
        if (selected) PROXY = selected.value;
        MATCH_THRESHOLD = normalizeThreshold(parseFloat($('sensitivitySelect').value));
        try {
            localStorage.setItem('baozi_proxy', PROXY);
            localStorage.setItem('baozi_opencv_threshold', String(MATCH_THRESHOLD));
        } catch (e) {}
        settingsModal.close();
        log('Pengaturan disimpan.', 'ok');
    }
    function validateReportForm() {
        var issue = $('reportIssue');
        var group = $('issueGroup');
        var error = $('issueError');
        var valid = issue.value.trim().length >= 5;
        group.classList.toggle('error', !valid);
        error.hidden = valid;
        issue.setAttribute('aria-invalid', valid ? 'false' : 'true');
        return valid;
    }
    async function sendReportToDiscord(nickname, issue) {
        var res = await fetch(reportEndpoint(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                nickname: (nickname || 'Anonymous').substring(0, 256),
                issue: issue.substring(0, 1024),
                timestamp: formatTimestamp()
            })
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
    }
    function openModal(modal, trigger) {
        lastModalTrigger = trigger;
        modal.showModal();
        var first = modal.querySelector('input, textarea, select, button');
        if (first) first.focus();
    }

    // ============================================================
    // EVENTS
    // ============================================================
    function init() {
        loadSavedSettings();
        updateOnlineStatus();
        document.querySelectorAll('.report-tools .chip').forEach(function (chip) { chip.dataset.label = chip.textContent.trim(); });
        renderReport();

        downloadForm.addEventListener('submit', startDownload);
        resetBtn.addEventListener('click', resetUI);

        document.querySelector('.report-tools').addEventListener('click', function (e) {
            var chip = e.target.closest('.chip');
            if (!chip) return;
            activeFilter = chip.dataset.f;
            renderReport();
        });
        reportSearch.addEventListener('input', function () {
            reportQuery = reportSearch.value.trim().toLowerCase();
            renderReport();
        });

        settingsBtn.addEventListener('click', function () { syncSettingsControls(); openModal(settingsModal, settingsBtn); });
        $('saveSettingsBtn').addEventListener('click', applySettingsFromModal);
        $('closeSettingsBtn').addEventListener('click', function () { settingsModal.close(); });
        settingsModal.addEventListener('close', function () { if (lastModalTrigger) lastModalTrigger.focus(); });

        $('reportLink').addEventListener('click', function () { openModal(reportModal, $('reportLink')); });
        $('closeReportBtn').addEventListener('click', function () { reportModal.close(); });
        reportModal.addEventListener('close', function () { if (lastModalTrigger) lastModalTrigger.focus(); });
        $('reportIssue').addEventListener('input', function () {
            $('issueGroup').classList.remove('error');
            $('issueError').hidden = true;
            $('reportIssue').setAttribute('aria-invalid', 'false');
        });
        $('submitReportBtn').addEventListener('click', async function () {
            if (!validateReportForm()) { $('reportIssue').focus(); return; }
            var button = $('submitReportBtn');
            button.disabled = true;
            button.setAttribute('aria-busy', 'true');
            button.textContent = 'Mengirim…';
            try {
                await sendReportToDiscord($('reportNickname').value.trim(), $('reportIssue').value.trim());
                alert('Laporan terkirim.');
                reportModal.close();
                $('reportNickname').value = '';
                $('reportIssue').value = '';
            } catch (e) {
                alert('Gagal mengirim laporan. Periksa koneksi lalu coba lagi.');
            } finally {
                button.disabled = false;
                button.removeAttribute('aria-busy');
                button.textContent = 'Kirim laporan';
            }
        });

        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.register('sw.js')
                .then(function (reg) { console.log('SW registered:', reg.scope); })
                .catch(function (err) { console.log('SW registration failed:', err); });
        }
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
