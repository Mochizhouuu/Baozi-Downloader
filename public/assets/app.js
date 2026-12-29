/* Baozi Downloader V5 — client logic.
 * Raw chapter images are fetched through the Cloudflare proxy with browser-style
 * headers and a separate referer; app credentials are never sent to image CDNs.
 * Banner templates, detection and cropping stay in the browser.
 */
import {
    PROXY_URL,
    MATCH_THRESHOLDS,
    DEFAULT_MATCH_THRESHOLD,
    BANNER_HEIGHT,
    MIN_IMAGE_WIDTH,
    MIN_IMAGE_HEIGHT,
    MAX_ASPECT_RATIO,
    formatThresholdValue,
    isBannerMatch,
    planBannerCrops,
    sniffImageType,
    mapWithConcurrency,
    isAllowedChapterHost,
    normalizeChapterInput,
    describeInputProblem,
    describeDownloadError,
    describeReportError,
    convertChapterUrlCandidates,
    originalWatermarkedUrl,
    extractImageLinks
} from './core.js';

'use strict';

(function () {
    // ============================================================
    // CONFIGURATION
    // ============================================================
    // Proxy 1 is the only supported worker: it runs the allowlisted proxy code
    // in worker/index.js. Proxy 2 used to be an open proxy and is no longer
    // offered in the UI.
    var PROXY = PROXY_URL;
    var MATCH_THRESHOLD = DEFAULT_MATCH_THRESHOLD;
    var TEMPLATE_TIMEOUT_MS = 5000;
    var OPENCV_LOCAL_TIMEOUT_MS = 30000;
    var OPENCV_REMOTE_TIMEOUT_MS = 30000;
    var OPENCV_RUNTIME_TIMEOUT_MS = 30000;
    var REQUEST_TIMEOUT_MS = 20000;
    var REPORT_TIMEOUT_MS = 12000;
    var WIDTH_MATCH_TOLERANCE = 0.25;
    var MAX_IMAGES = 200;
    var IMAGE_CONCURRENCY = 3;
    var IMAGE_FETCH_DELAY_MS = 120;
    var MAX_ATTEMPTS = 3;
    var APP_REFERER = 'https://appgb.baozimh.com/';
    var THEME_COLOR = { light: '#f3f5f5', dark: '#0a0c0c' };

    // ============================================================
    // STATE + DOM
    // ============================================================
    var templateMats = [];
    var opencvReady = false;
    var opencvLoading = false;
    var opencvRetryCount = 0;
    var bannerRetryCount = 0;
    var bannerReady = false;
    var bannerLoading = false;
    var isProcessing = false;
    var currentAbortController = null;
    var results = [];
    var lastRun = null;
    var activeFilter = 'all';
    var reportQuery = '';
    var lastModalTrigger = null;
    var alertSource = '';
    var alertRetryHandler = null;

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
    var logToggle = $('logToggle');
    var logPanel = document.querySelector('.log-panel');
    var stepperSteps = Array.prototype.slice.call(document.querySelectorAll('.step'));
    var reportSection = $('reportSection');
    var reportWrap = $('reportWrap');
    var reportCount = $('reportCount');
    var reportSummary = $('reportSummary');
    var reportList = $('reportList');
    var reportSearch = $('reportSearch');
    var settingsModal = $('settingsModal');
    var reportModal = $('reportModal');
    var formAlert = $('formAlert');
    var formAlertText = $('formAlertText');
    var formAlertActions = $('formAlertActions');
    var formAlertRetry = $('formAlertRetry');
    var formAlertClose = $('formAlertClose');
    var reportFeedback = $('reportFeedback');
    var searchForm = $('searchForm');
    var searchInput = $('searchInput');
    var searchBtn = $('searchBtn');
    var searchBack = $('searchBack');
    var searchStatus = $('searchStatus');
    var searchList = $('searchList');
    var urlTab = $('urlTab');
    var searchTab = $('searchTab');
    var urlPane = $('urlPane');
    var searchPane = $('searchPane');

    // ============================================================
    // THEME (system default, explicit light/dark stored locally)
    // ============================================================
    function effectiveTheme() {
        if (root.dataset.theme === 'light' || root.dataset.theme === 'dark') return root.dataset.theme;
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    function syncThemeColorMeta() {
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', THEME_COLOR[effectiveTheme()]);
    }
    function applyTheme(theme) {
        if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
        else delete root.dataset.theme;
        try { localStorage.setItem('baozi_theme', theme); } catch (e) {}
        syncThemeColorMeta();
    }
    themeBtn.addEventListener('click', function () {
        applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
    });
    if (window.matchMedia) {
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeColorMeta);
    }
    syncThemeColorMeta();

    // ============================================================
    // OPENCV LOADER (local first, CDN fallbacks, retryable)
    // ============================================================
    // Keep the primary fallback on the same OpenCV major/minor version as the
    // vendored copy (public/opencv/opencv.js). The older CDN build is only a
    // last-resort fallback if docs.opencv.org/4.14.0 is unavailable.
    function opencvSources() {
        return [
            'opencv/opencv.js',
            'https://docs.opencv.org/4.14.0/opencv.js',
            'https://docs.opencv.org/4.8.0/opencv.js'
        ];
    }
    function startOpenCvLoad() {
        if (opencvReady || opencvLoading) return;
        opencvLoading = true;
        engineTagText.textContent = 'OpenCV: loading…';
        engineTag.classList.remove('ready', 'error');
        var sources = opencvSources();
        var attempt = 0;
        function tryLoad(src) {
            var local = src.indexOf('http') !== 0;
            var loadUrl = src;
            if (opencvRetryCount > 0) {
                loadUrl += (loadUrl.indexOf('?') >= 0 ? '&' : '?') + 'retry=' + opencvRetryCount;
            }
            var script = document.createElement('script');
            script.async = true;
            script.src = loadUrl;
            var settled = false;
            var timer = null;
            function fail() {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (script.parentNode) script.parentNode.removeChild(script);
                log('Failed to load ' + (local ? 'local OpenCV' : 'OpenCV from CDN') + ', trying the next source…', 'warn');
                attempt++;
                if (attempt < sources.length) tryLoad(sources[attempt]);
                else { opencvLoading = false; onOpenCvFailed(); }
            }
            timer = setTimeout(fail, local ? OPENCV_LOCAL_TIMEOUT_MS : OPENCV_REMOTE_TIMEOUT_MS);
            script.onload = function () {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                opencvLoading = false;
                onOpenCvLoaded();
            };
            script.onerror = fail;
            document.head.appendChild(script);
        }
        tryLoad(sources[0]);
    }
    startOpenCvLoad();

    function onOpenCvLoaded() {
        function usable() {
            try { var m = new cv.Mat(); m.delete(); return true; } catch (e) { return false; }
        }
        if (typeof cv !== 'undefined' && cv.onRuntimeInitialized !== undefined) {
            cv.onRuntimeInitialized = function () {
                if (opencvReady) return;
                opencvReady = true;
                loadBannerReferences();
            };
        }
        // 4.14 initialises WASM more slowly on phones, so wait up to 30 s
        // for cv.Mat to become usable before reporting a failure.
        var tries = 0;
        var maxTries = Math.ceil(OPENCV_RUNTIME_TIMEOUT_MS / 100);
        var timer = setInterval(function () {
            if (typeof cv !== 'undefined' && cv.Mat && usable()) {
                clearInterval(timer);
                if (!opencvReady) {
                    opencvReady = true;
                    loadBannerReferences();
                }
            } else if (++tries > maxTries) {
                clearInterval(timer);
                if (!opencvReady) onOpenCvFailed();
            }
        }, 100);
    }
    function onOpenCvFailed() {
        opencvReady = false;
        log('Failed to load OpenCV from every source. Check your internet connection.', 'err');
        engineTagText.textContent = 'OpenCV: error';
        engineTag.classList.remove('ready');
        engineTag.classList.add('error');
        updateDownloadBtn();
        showAlert('opencv', 'OpenCV failed to load, so banners cannot be detected yet. Check your connection and reload the OpenCV engine.', {
            retryLabel: 'Reload OpenCV',
            onRetry: retryOpenCv
        });
    }
    function retryOpenCv() {
        if (opencvLoading) return;
        opencvRetryCount++;
        opencvReady = false;
        bannerReady = false;
        bannerLoading = false;
        deleteTemplateMats();
        try { window.cv = undefined; } catch (e) {}
        updateDownloadBtn();
        hideAlert('opencv');
        startOpenCvLoad();
    }
    function retryBannerTemplates() {
        if (!opencvReady) { retryOpenCv(); return; }
        if (bannerLoading) return;
        bannerRetryCount++;
        ['banner690', 'banner800', 'banner1280', 'banner2000'].forEach(function (id) {
            var img = $(id);
            if (!img) return;
            var base = img.getAttribute('data-src') || img.getAttribute('src') || '';
            if (!base) return;
            img.setAttribute('data-src', base.split('?')[0]);
            // Re-request failed template images with a cache-buster before retrying.
            img.src = base.split('?')[0] + '?retry=' + bannerRetryCount;
        });
        hideAlert('opencv');
        loadBannerReferences();
    }

    // ============================================================
    // HELPERS
    // ============================================================
    function log(message, kind) {
        var line = document.createElement('span');
        if (kind === 'err' || kind === 'warn' || kind === 'ok') line.className = 'log-' + kind;
        var prefix = kind === 'err' ? '! ' : kind === 'warn' ? '~ ' : '> ';
        line.textContent = prefix + message;
        logBox.appendChild(line);
        logBox.appendChild(document.createElement('br'));
        // Surface errors even if the user collapsed the log.
        if (kind === 'err' && logPanel && logPanel.classList.contains('collapsed')) {
            toggleLog(false);
        }
        logBox.scrollTop = logBox.scrollHeight;
    }
    // Collapse / expand the process log. Errors auto-reopen it.
    function toggleLog(collapsed) {
        if (!logPanel || !logToggle) return;
        var isCollapsed = typeof collapsed === 'boolean'
            ? collapsed
            : !logPanel.classList.contains('collapsed');
        logPanel.classList.toggle('collapsed', isCollapsed);
        logToggle.setAttribute('aria-expanded', String(!isCollapsed));
    }
    // Inline, accessible feedback under the URL form. One alert at a time;
    // each source (opencv/input/download) only clears its own message.
    function showAlert(source, message, options) {
        options = options || {};
        alertSource = source || 'general';
        alertRetryHandler = typeof options.onRetry === 'function' ? options.onRetry : null;
        formAlertText.textContent = message;
        formAlert.classList.remove('warn', 'ok');
        if (options.kind === 'warn') formAlert.classList.add('warn');
        else if (options.kind === 'ok') formAlert.classList.add('ok');
        if (alertRetryHandler) {
            formAlertRetry.textContent = options.retryLabel || 'Try again';
            formAlertActions.hidden = false;
        } else {
            formAlertRetry.textContent = '';
            formAlertActions.hidden = true;
        }
        formAlert.hidden = false;
    }
    function hideAlert(source) {
        if (!formAlert || formAlert.hidden) return;
        if (source && alertSource !== source) return;
        formAlert.hidden = true;
        alertSource = '';
        alertRetryHandler = null;
        formAlertText.textContent = '';
        formAlertRetry.textContent = '';
        formAlertActions.hidden = true;
    }
    function handleAlertRetry() {
        var handler = alertRetryHandler;
        if (!handler || isProcessing) return;
        hideAlert();
        var result;
        try { result = handler(); } catch (err) {
            log('Retry failed: ' + ((err && err.message) || err), 'err');
            return;
        }
        if (result && typeof result.catch === 'function') {
            result.catch(function (err) {
                log('Retry failed: ' + ((err && err.message) || err), 'err');
            });
        }
    }
    function appError(code, message, extra) {
        var err = new Error(message || code);
        err.code = code;
        if (extra) Object.keys(extra).forEach(function (k) { err[k] = extra[k]; });
        return err;
    }
    // The progress bar only exists while a download is actually running.
    // Map the current phase to a 1-4 step index for the stepper.
    function stepForPhase(pct, phase) {
        var p = String(phase || '');
        if (/proxy|connect/i.test(p)) return 1;
        if (/chapter data|fetching chapter/i.test(p)) return 2;
        if (/download/i.test(p)) return 3;
        if (/zip|building|done/i.test(p)) return 4;
        if (pct >= 100) return 4;
        if (pct >= 90) return 4;
        if (pct >= 5) return 3;
        return 1;
    }
    function updateStepper(pct, phase) {
        var active = stepForPhase(pct, phase);
        stepperSteps.forEach(function (el, i) {
            var n = i + 1;
            el.classList.toggle('done', n < active);
            el.classList.toggle('active', n === active);
        });
    }
    function setProgress(pct, phase) {
        var value = Math.max(0, Math.min(100, pct));
        progressFill.style.width = value + '%';
        progressPct.textContent = Math.round(value) + '%';
        progressTrack.setAttribute('aria-valuenow', String(Math.round(value)));
        if (phase) phaseLabel.textContent = phase;
        updateStepper(value, phase);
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
        var parts = new Intl.DateTimeFormat('en-GB', {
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
        return MATCH_THRESHOLDS.reduce(function (closest, current) {
            return Math.abs(current - v) < Math.abs(closest - v) ? current : closest;
        }, MATCH_THRESHOLDS[0]);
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
    // Network status is shown through the OpenCV chip and the Download
    // button, not log lines: only offline events are written to the log.
    window._wasOnline = navigator.onLine;
    function updateOnlineStatus() {
        if (navigator.onLine) {
            if (bannerReady && !isProcessing) downloadBtn.disabled = false;
            window._wasOnline = true;
        } else {
            downloadBtn.disabled = true;
            if (window._wasOnline !== false) { log('No internet connection.', 'err'); window._wasOnline = false; }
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
        engineTagText.textContent = 'OpenCV: loading templates…';
        engineTag.classList.remove('ready', 'error');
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
                    log('Template ' + (img.id || '') + ' failed: ' + err.message, 'err');
                    if (normalized) {
                        safeDelete(normalized.raw); safeDelete(normalized.gray);
                        safeDelete(normalized.edge); safeDelete(normalized.dark);
                    }
                    safeDelete(mask); safeDelete(grayRaw);
                }
            });
            bannerReady = templateMats.length > 0;
            if (!bannerReady) throw new Error('No banner templates loaded.');
            log('Ready.', 'ok');
            engineTagText.textContent = 'OpenCV: ready (' + templateMats.length + ')';
            engineTag.classList.add('ready');
            engineTag.classList.remove('error');
            hideAlert('opencv');
        } catch (err) {
            deleteTemplateMats();
            bannerReady = false;
            engineTagText.textContent = 'OpenCV: error';
            engineTag.classList.add('error');
            engineTag.classList.remove('ready');
            log('Failed to load banner templates: ' + (err.message || String(err)), 'err');
            showAlert('opencv', 'Banner templates failed to load, so chapter downloads are disabled. Try reloading the templates.', {
                retryLabel: 'Reload templates',
                onRetry: retryBannerTemplates
            });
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
            var isBanner = isBannerMatch(best, MATCH_THRESHOLD);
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
    function buildProxyUrl(targetUrl, referer) {
        var proxy = new URL(PROXY);
        proxy.searchParams.set('url', targetUrl);
        if (referer) proxy.searchParams.set('referer', referer);
        return proxy.toString();
    }
    async function fetchViaProxy(url, signal) {
        var target = new URL(url);
        if (!isAllowedChapterHost(target.hostname)) {
            throw appError('INVALID_URL', 'Unsupported host: ' + target.hostname);
        }
        var timed = withTimeout(signal, REQUEST_TIMEOUT_MS);
        try {
            var res = await fetch(buildProxyUrl(url, APP_REFERER), { signal: timed.signal, cache: 'no-store' });
            if (!res.ok) {
                var detail = await readErrorDetail(res);
                throw appError('HTTP_' + res.status, 'HTTP ' + res.status + (detail ? ' — ' + detail : ''));
            }
            return await res.text();
        } catch (err) {
            if (signal && signal.aborted) throw err;
            if (timed.didTimeout()) throw appError('TIMEOUT', 'Request timed out while contacting the proxy');
            if (err && err.name === 'TypeError') throw appError('NETWORK', 'Could not connect to the proxy');
            throw err;
        } finally { timed.cancel(); }
    }
    async function readErrorDetail(res) {
        try {
            var type = res.headers.get('content-type') || '';
            if (type.indexOf('application/json') >= 0) {
                var body = await res.json();
                return body.error || body.detail || '';
            }
            return (await res.text()).slice(0, 120);
        } catch (e) { return ''; }
    }
    async function fetchChapterHtmlWithFallback(candidates, signal) {
        var lastErr;
        for (var i = 0; i < candidates.length; i++) {
            var url = candidates[i];
            try {
                var html = await fetchViaProxy(url, signal);
                return { html: html, url: url };
            } catch (err) {
                if ((signal && signal.aborted) || err.name === 'AbortError') throw err;
                lastErr = err;
                log('Host failed (' + new URL(url).hostname + '): ' + err.message + ', trying the next host…', 'warn');
            }
        }
        throw appError('CHAPTER_FETCH', 'All hosts failed' + (lastErr ? ' (last error: ' + lastErr.message + ')' : ''));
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
    // ============================================================
    // REPORT (built with DOM APIs; no untrusted HTML)
    // ============================================================
    function isAcceptableImage(img) {
        if (img.naturalWidth < MIN_IMAGE_WIDTH) return false;
        if (img.naturalHeight < MIN_IMAGE_HEIGHT) return false;
        var ar = Math.max(img.naturalWidth, img.naturalHeight) / Math.max(1, Math.min(img.naturalWidth, img.naturalHeight));
        if (ar > MAX_ASPECT_RATIO) return false;
        return true;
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
                else reject(new Error('Invalid image dimensions'));
            };
            img.onerror = function () { URL.revokeObjectURL(objectUrl); reject(new Error('Failed to read image')); };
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
            if (c > 0) log('Primary CDN failed, trying backup CDN…', 'warn');
            for (var attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
                var timed = withTimeout(signal, REQUEST_TIMEOUT_MS);
                try {
                    var res = await fetch(buildProxyUrl(url, APP_REFERER), { signal: timed.signal, cache: 'no-store' });
                    if (!res.ok) {
                        var detail = await readErrorDetail(res);
                        throw appError('IMAGE_HTTP', 'Proxy returned HTTP ' + res.status + (detail ? ' — ' + detail : ''));
                    }
                    var type = res.headers.get('content-type') || '';
                    if (type && !/^image\//i.test(type) && type.indexOf('octet-stream') < 0) {
                        if (res.body) { try { await res.body.cancel(); } catch (e) {} }
                        throw appError('IMAGE_TYPE', 'Proxy returned non-image data (' + type + ')');
                    }
                    var blob = await res.blob();
                    if (blob.size < 100) throw appError('IMAGE_SMALL', 'Image is too small');
                    var ext = extensionFromUrl(url);
                    // Content sniffing: CDN URLs can lack an extension or end in
                    // the wrong one (e.g. .jpg serving WebP/PNG). Trust the bytes.
                    var head = blob.size ? new Uint8Array(await blob.slice(0, 64).arrayBuffer()) : new Uint8Array(0);
                    var sniffed = sniffImageType(head);
                    if (sniffed === 'avif') {
                        ext = 'avif';
                        var jpeg = await avifToJpeg(blob);
                        if (jpeg) { blob = jpeg; ext = 'jpg'; }
                    } else if (sniffed) {
                        ext = sniffed;
                    }
                    return { blob: blob, ext: ext };
                } catch (err) {
                    if (signal && signal.aborted) throw err;
                    if (timed.didTimeout()) lastErr = appError('IMAGE_TIMEOUT', 'Timed out while downloading the image');
                    else if (err && err.name === 'TypeError') lastErr = appError('IMAGE_NETWORK', 'Could not connect to the proxy');
                    else lastErr = err;
                } finally { timed.cancel(); }
                if (attempt < MAX_ATTEMPTS) {
                    log('   retry ' + (attempt + 1) + '/' + MAX_ATTEMPTS + ' (' + lastErr.message + ')', 'warn');
                    await delay(700 * attempt, signal);
                }
            }
        }
        throw lastErr || appError('IMAGE_FAILED', 'Failed to download image');
    }

    // ============================================================
    // REPORT (built with DOM APIs; no untrusted HTML)
    // ============================================================
    function statusKind(status) {
        return (status === 'top' || status === 'bottom') ? 'cut' : status;
    }
    function tagFor(status) {
        if (status === 'top') return 'TOP';
        if (status === 'bottom') return 'BOTTOM';
        if (status === 'keep') return 'INTACT';
        if (status === 'skip') return 'SKIPPED';
        return 'FAILED';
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
            reportCount.textContent = '0 pages';
            reportList.replaceChildren();
            return;
        }
        reportSection.hidden = false;
        reportWrap.hidden = false;
        reportCount.textContent = rows.length + (rows.length === 1 ? ' page' : ' pages');
        var counts = { total: rows.length, top: 0, bottom: 0, keep: 0, skip: 0, fail: 0 };
        rows.forEach(function (r) { if (counts[r.status] !== undefined) counts[r.status]++; });
        var cut = counts.top + counts.bottom;
        reportSummary.textContent = counts.total + (counts.total === 1 ? ' page' : ' pages') + ' — ' + cut + ' trimmed (top ' + counts.top + ' · bottom ' + counts.bottom + ') · ' +
            counts.keep + ' intact · ' + counts.skip + ' skipped · ' + counts.fail + ' failed';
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
            empty.textContent = 'Nothing matches the current filter or search.';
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
            sub.textContent = (r.w || '?') + '×' + (r.h || '?') + 'px · score ' + fmtScore(r.topScore) + '/' + fmtScore(r.bottomScore);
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
            lines.push('Size: ' + fmtBytes(r.origSize) + ' → ' + fmtBytes(r.finalSize) + (saved > 0 ? ' (saved ' + fmtBytes(saved) + ')' : ''));
            if (kind === 'cut') {
                lines.push('Result: ' + r.w + '×' + r.h + ' → ' + r.w + '×' + Math.max(0, (r.h || 0) - (r.cropTop || 0) - (r.cropBot || 0)) +
                    ' (trimmed top ' + (r.cropTop || 0) + 'px, bottom ' + (r.cropBot || 0) + 'px)');
            }
            lines.push('Threshold: ' + MATCH_THRESHOLD);
            if (r.note) lines.push('Note: ' + r.note);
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
    function countResults() {
        var counts = { saved: 0, top: 0, bottom: 0, both: 0, keep: 0, skip: 0, fail: 0 };
        results.forEach(function (r) {
            if (!r) return;
            if (r.status === 'top' || r.status === 'bottom') {
                counts.saved++;
                counts[r.status]++;
                if ((r.cropTop || 0) > 0 && (r.cropBot || 0) > 0) counts.both++;
            } else if (r.status === 'keep') {
                counts.saved++;
                counts.keep++;
            } else if (r.status === 'skip') {
                counts.skip++;
            } else {
                counts.fail++;
            }
        });
        return counts;
    }
    function failedIndices() {
        var list = [];
        results.forEach(function (r, i) { if (r && r.status === 'fail') list.push(i); });
        return list;
    }
    function logSummary() {
        var counts = countResults();
        log('Done: ' + counts.saved + ' saved (top ' + counts.top + ', bottom ' + counts.bottom +
            ', both edges ' + counts.both + ', skipped ' + counts.skip + ', intact ' + counts.keep + ', failed ' + counts.fail + ')',
            counts.fail ? 'warn' : 'ok');
    }

    async function downloadAndCrop(run, indices, signal) {
        var links = run.links;
        if (results.length !== links.length) results = new Array(links.length);
        var total = indices.length;
        var completed = 0;

        await mapWithConcurrency(indices, IMAGE_CONCURRENCY, async function (i) {
            var url = links[i];
            if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
            var ext = extensionFromUrl(url);
            var filename = pageName(i, ext);
            log('[' + (i + 1) + '/' + links.length + '] ' + filename);
            delete run.files[i];
            try {
                var raw = await fetchRawImage(url, signal);
                ext = raw.ext;
                filename = pageName(i, ext);
                var img = await decodeImage(raw.blob);
                var w = img.naturalWidth, h = img.naturalHeight;
                if (!isAcceptableImage(img)) {
                    log('   skip small image (' + w + '×' + h + ') — not a chapter page', 'warn');
                    results[i] = { idx: i, name: filename, w: w, h: h, origSize: raw.blob.size || 0, finalSize: 0, status: 'skip', note: 'size ' + w + '×' + h };
                    return;
                }
                var top = checkBannerRegion(img, 'top');
                var bottom = checkBannerRegion(img, 'bottom');
                var base = { idx: i, name: filename, w: w, h: h, origSize: raw.blob.size || 0, topScore: top.score, bottomScore: bottom.score };

                if (top.isFullImageBanner && top.isBanner) {
                    log('   skip full-page banner (' + top.confidence + ', score ' + top.score.toFixed(3) + ')', 'warn');
                    results[i] = Object.assign({}, base, { finalSize: raw.blob.size || 0, status: 'skip', note: 'full-image ' + top.confidence });
                    return;
                }
                // Guard against cutting both banners when that would leave
                // too little page content (short pages / both-edge banners).
                var cropPlan = planBannerCrops(h, top, bottom, BANNER_HEIGHT);
                var cutTop = cropPlan.cutTop;
                var cutBot = cropPlan.cutBot;
                var wantedCut = top.isBanner || bottom.isBanner;
                var finalBlob, status, note;
                if (cutTop || cutBot) {
                    finalBlob = await cropBanners(img, cutTop, cutBot);
                    if (cutTop && cutBot) {
                        status = top.score >= bottom.score ? 'top' : 'bottom';
                        note = 'top+bottom (top ' + top.score.toFixed(3) + ', bottom ' + bottom.score.toFixed(3) + ')';
                    } else if (cutTop) {
                        status = 'top';
                        note = 'score ' + top.score.toFixed(3) + ' ' + top.confidence;
                    } else {
                        status = 'bottom';
                        note = 'score ' + bottom.score.toFixed(3) + ' ' + bottom.confidence;
                    }
                    ext = 'jpg';
                    filename = pageName(i, 'jpg');
                    log('   trimmed ' + (cutTop && cutBot ? 'top+bottom' : status === 'top' ? 'top' : 'bottom') +
                        ' (' + note + ')', 'warn');
                } else {
                    finalBlob = raw.blob;
                    status = 'keep';
                    note = wantedCut ? 'crop skipped to keep enough content' : 'below threshold ' + MATCH_THRESHOLD;
                    log('   intact (top ' + top.score.toFixed(3) + ', bottom ' + bottom.score.toFixed(3) + ')', 'ok');
                }
                results[i] = Object.assign({}, base, {
                    name: filename, finalSize: finalBlob ? finalBlob.size || 0 : 0, status: status, note: note,
                    cropTop: cutTop, cropBot: cutBot
                });
                if (finalBlob) run.files[i] = { name: filename, blob: finalBlob };
            } catch (err) {
                if (err.name === 'AbortError') throw err;
                var message = (err && err.message) || 'Failed to download image';
                log('   failed: ' + message, 'err');
                results[i] = { idx: i, name: filename, w: 0, h: 0, origSize: 0, finalSize: 0, status: 'fail', topScore: NaN, bottomScore: NaN, note: message };
            } finally {
                completed++;
                setProgress((completed / total) * 90, 'Downloading ' + completed + '/' + total);
                renderReport();
            }
            if (IMAGE_FETCH_DELAY_MS > 0) await delay(IMAGE_FETCH_DELAY_MS, signal);
        }, signal);
    }

    function buildZipFromRun() {
        var keys = Object.keys(lastRun.files).map(Number).sort(function (a, b) { return a - b; });
        if (keys.length === 0) return Promise.resolve(null);
        var zip = new JSZip();
        keys.forEach(function (i) {
            zip.file(lastRun.files[i].name, lastRun.files[i].blob);
        });
        log('Building ZIP (' + keys.length + ' pages)…');
        setProgress(95, 'Building ZIP…');
        return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } },
            function (metadata) { setProgress(90 + metadata.percent * 0.1, 'Building ZIP…'); });
    }

    function triggerZipDownload(zipBlob, title) {
        var zipName = sanitizeFilename(title) + '.zip';
        var anchor = document.createElement('a');
        anchor.href = URL.createObjectURL(zipBlob);
        anchor.download = zipName;
        anchor.click();
        setTimeout(function () { URL.revokeObjectURL(anchor.href); }, 1000);
        log('ZIP saved as "' + zipName + '"', 'ok');
        setProgress(100, 'Done');
        return zipName;
    }

    function offerRetryFailed(prefix) {
        var failed = failedIndices();
        if (!failed.length) return;
        showAlert('download',
            prefix + ' ' + failed.length + (failed.length === 1 ? ' page' : ' pages') + ' failed to download. Retry only the failed pages; the ZIP will be rebuilt.',
            { kind: 'warn', retryLabel: 'Retry failed pages', onRetry: retryFailedPages });
    }

    async function retryFailedPages() {
        if (isProcessing || !lastRun || !bannerReady) return;
        if (!navigator.onLine) {
            log('No internet connection.', 'err');
            showAlert('download', 'No internet connection. Connect your device and try again.', {
                kind: 'warn', retryLabel: 'Try again', onRetry: retryFailedPages
            });
            return;
        }
        var failed = failedIndices();
        if (!failed.length) { hideAlert('download'); return; }
        beginProcessing(false);
        setProgress(5, 'Retrying failed pages…');
        try {
            log('Retrying ' + failed.length + ' failed ' + (failed.length === 1 ? 'page' : 'pages') + '…');
            await downloadAndCrop(lastRun, failed, currentAbortController.signal);
            logSummary();
            var zipBlob = await buildZipFromRun();
            if (!zipBlob) throw appError('ALL_FAILED', 'No pages downloaded successfully');
            triggerZipDownload(zipBlob, lastRun.title);
            if (failedIndices().length) offerRetryFailed('ZIP updated, but');
            else log('All pages downloaded successfully.', 'ok');
        } catch (err) {
            if (err.name === 'AbortError') {
                log('Download cancelled.', 'err');
            } else {
                log('Retry failed: ' + ((err && err.message) || err), 'err');
                offerRetryFailed('Still');
            }
        } finally {
            endProcessing();
        }
    }

    function beginProcessing(fresh) {
        isProcessing = true;
        currentAbortController = new AbortController();
        hideAlert('download');
        if (fresh) {
            lastRun = null;
            results = [];
            renderReport();
            logBox.textContent = '';
        }
        downloadBtn.disabled = true;
        downloadBtn.setAttribute('aria-busy', 'true');
        downloadBtn.classList.add('loading');
        setResetButtonLabel(true);
        showProgress(true);
        setProgress(fresh ? 2 : 5, fresh ? 'Connecting to proxy…' : 'Retrying failed pages…');
        urlInput.disabled = true;
    }

    function endProcessing() {
        isProcessing = false;
        currentAbortController = null;
        downloadBtn.classList.remove('loading');
        downloadBtn.removeAttribute('aria-busy');
        setResetButtonLabel(false);
        urlInput.disabled = false;
        updateDownloadBtn();
    }

    async function startDownload(event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (isProcessing) return;
        if (!navigator.onLine) {
            log('No internet connection.', 'err');
            showAlert('download', 'No internet connection. Connect your device and try again.', {
                kind: 'warn', retryLabel: 'Try again', onRetry: startDownload
            });
            return;
        }
        var parsed = normalizeChapterInput(urlInput.value);
        if (!parsed.ok) {
            var problem = describeInputProblem(parsed);
            urlInput.setAttribute('aria-invalid', 'true');
            urlInput.classList.remove('shake');
            void urlInput.offsetWidth;
            urlInput.classList.add('shake');
            urlInput.focus();
            showAlert('input', problem);
            log(problem, 'warn');
            return;
        }
        urlInput.removeAttribute('aria-invalid');
        urlInput.classList.remove('shake');
        hideAlert('input');
        if (!bannerReady) {
            log('OpenCV templates are not ready.', 'warn');
            showAlert('opencv', describeDownloadError(appError('OPENCV_NOT_READY')), {
                retryLabel: opencvReady ? 'Reload templates' : 'Reload OpenCV',
                onRetry: opencvReady ? retryBannerTemplates : retryOpenCv
            });
            return;
        }
        beginProcessing(true);
        log('Checking connection…');
        if (!await checkRealConnection()) {
            log('Could not reach the proxy. Check your internet connection and try again.', 'err');
            endProcessing();
            showAlert('download', describeDownloadError(appError('PROXY_UNREACHABLE')), {
                retryLabel: 'Try again', onRetry: startDownload
            });
            return;
        }
        try {
            var candidates = convertChapterUrlCandidates(parsed.url);
            log('Fetching chapter data…');
            setProgress(8, 'Fetching chapter data…');
            var fetched = await fetchChapterHtmlWithFallback(candidates, currentAbortController.signal);
            log('Chapter data received');
            var chapterTitle = extractChapterTitle(fetched.html);
            log('Title: "' + chapterTitle + '"');
            var imageLinks = extractImageLinks(fetched.html, fetched.url, DOMParser);
            log(imageLinks.length + (imageLinks.length === 1 ? ' image found' : ' images found'));
            if (imageLinks.length === 0) throw appError('NO_IMAGES', 'No chapter images found');
            if (imageLinks.length > MAX_IMAGES) {
                log('Found ' + imageLinks.length + ' images, capped at ' + MAX_IMAGES + '.', 'warn');
                imageLinks = imageLinks.slice(0, MAX_IMAGES);
            }
            lastRun = { links: imageLinks, title: chapterTitle, files: {} };
            results = new Array(imageLinks.length);
            await downloadAndCrop(lastRun, imageLinks.map(function (_, i) { return i; }), currentAbortController.signal);
            logSummary();
            if (Object.keys(lastRun.files).length === 0) {
                var counts = countResults();
                if (counts.fail === 0 && counts.skip > 0) throw appError('NO_VALID_PAGES', 'All images were too small or not chapter pages');
                throw appError('ALL_FAILED', 'All images failed to download');
            }
            var zipBlob = await buildZipFromRun();
            if (!zipBlob) throw appError('ALL_FAILED', 'Empty ZIP');
            var zipName = triggerZipDownload(zipBlob, chapterTitle);
            if (failedIndices().length) offerRetryFailed('ZIP saved, but');
            else showAlert('download', 'ZIP "' + zipName + '" saved to your device.', { kind: 'ok' });
        } catch (err) {
            if (err && (err.name === 'AbortError' || (currentAbortController && currentAbortController.signal.aborted))) {
                log('Download cancelled.', 'err');
            } else {
                log('Error: ' + ((err && err.message) || err), 'err');
                var code = err && err.code;
                var retryable = code !== 'NO_IMAGES' && code !== 'NO_VALID_PAGES';
                showAlert('download', describeDownloadError(err), retryable ? {
                    retryLabel: 'Try again', onRetry: startDownload
                } : null);
            }
        } finally {
            endProcessing();
        }
    }

    function resetUI() {
        if (isProcessing) {
            if (currentAbortController) currentAbortController.abort();
            log('Cancelling…', 'warn');
            return;
        }
        urlInput.value = '';
        urlInput.removeAttribute('aria-invalid');
        urlInput.classList.remove('shake');
        lastRun = null;
        results = [];
        renderReport();
        hideAlert();
        showProgress(false);
        setProgress(0, 'Progress');
        stepperSteps.forEach(function (el) { el.classList.remove('done', 'active'); });
        logBox.textContent = '';
        log('Ready.', 'ok');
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
        label.textContent = cancelling ? 'Cancel' : 'Reset';
        undoIcon.hidden = cancelling;
        cancelIcon.hidden = !cancelling;
        resetBtn.title = cancelling ? 'Cancel the running download' : '';
    }

    // ============================================================
    // SETTINGS + REPORT FORM
    // ============================================================
    function loadSavedSettings() {
        try {
            var savedThreshold = localStorage.getItem('baozi_opencv_threshold');
            if (savedThreshold) MATCH_THRESHOLD = normalizeThreshold(parseFloat(savedThreshold));
        } catch (e) {}
        syncSettingsControls();
    }
    function syncSettingsControls() {
        $('sensitivitySelect').value = formatThresholdValue(MATCH_THRESHOLD);
    }
    function applySettingsFromModal() {
        MATCH_THRESHOLD = normalizeThreshold(parseFloat($('sensitivitySelect').value));
        try {
            localStorage.setItem('baozi_opencv_threshold', String(MATCH_THRESHOLD));
        } catch (e) {}
        settingsModal.close();
        log('Settings saved.', 'ok');
    }
    function validateReportForm() {
        var issue = $('reportIssue');
        var group = $('issueGroup');
        var error = $('issueError');
        var length = issue.value.trim().length;
        var valid = length >= 5 && length <= 1000;
        group.classList.toggle('error', !valid);
        error.textContent = length > 1000 ? 'Description must be 1000 characters or fewer.' : 'Please enter at least 5 characters.';
        error.hidden = valid;
        issue.setAttribute('aria-invalid', valid ? 'false' : 'true');
        return valid;
    }
    function showReportFeedback(message, kind) {
        reportFeedback.textContent = message;
        reportFeedback.classList.toggle('ok', kind === 'ok');
        reportFeedback.classList.toggle('err', kind !== 'ok');
        reportFeedback.hidden = false;
    }
    function hideReportFeedback() {
        reportFeedback.hidden = true;
        reportFeedback.textContent = '';
        reportFeedback.classList.remove('ok', 'err');
    }
    function resetReportValidation() {
        $('issueGroup').classList.remove('error');
        $('issueError').hidden = true;
        $('reportIssue').setAttribute('aria-invalid', 'false');
        hideReportFeedback();
    }
    async function sendReportToDiscord(nickname, issue) {
        var timed = withTimeout(null, REPORT_TIMEOUT_MS);
        try {
            var res = await fetch(reportEndpoint(), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    nickname: (nickname || 'Anonymous').substring(0, 80),
                    issue: issue.substring(0, 1000),
                    timestamp: formatTimestamp()
                }),
                signal: timed.signal
            });
            if (!res.ok) {
                var detail = await readErrorDetail(res);
                throw appError('REPORT_HTTP', 'HTTP ' + res.status + (detail ? ' — ' + detail : ''), { status: res.status });
            }
        } catch (err) {
            if (timed.didTimeout()) throw appError('TIMEOUT', 'Sending the report timed out');
            if (err && err.name === 'TypeError') throw appError('REPORT_NETWORK', 'Could not connect to the proxy');
            throw err;
        } finally {
            timed.cancel();
        }
    }
    function openModal(modal, trigger) {
        lastModalTrigger = trigger;
        modal.showModal();
        var first = modal.querySelector('input, textarea, select, button');
        if (first) first.focus();
    }

    // ============================================================
    // TABS: URL vs Search — two modes share one panel so the page does
    // not grow long with two stacked panels.
    // Keyboard: Left/Right arrows switch tabs.
    // ============================================================
    function switchTab(name) {
        if (!urlTab || !searchTab) return;
        var isUrl = name === 'url';
        urlTab.setAttribute('aria-selected', String(isUrl));
        searchTab.setAttribute('aria-selected', String(!isUrl));
        urlTab.tabIndex = isUrl ? 0 : -1;
        searchTab.tabIndex = isUrl ? -1 : 0;
        urlPane.hidden = !isUrl;
        searchPane.hidden = isUrl;
    }

    function initTabs() {
        if (!urlTab || !searchTab) return;
        urlTab.addEventListener('click', function () { switchTab('url'); });
        searchTab.addEventListener('click', function () { switchTab('search'); });
        var strip = document.querySelector('.tab-strip');
        if (strip) strip.addEventListener('keydown', function (e) {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            (urlTab.getAttribute('aria-selected') === 'true' ? searchTab : urlTab).click();
        });
    }

    // ============================================================
    // SEARCH: title -> works -> chapters -> URL filled in automatically.
    // /search and /series are JSON endpoints on the corsproxy worker
    // (parsed server-side). Covers go through the generic proxy as
    // blob: URLs (CSP img-src: 'self' data: blob:); on failure =>
    // monogram placeholder.
    // ============================================================
    var searchBusy = false;
    var lastSearchQuery = '';
    var lastSearchWorks = null;
    var openWork = null;
    var coverBlobs = [];
    var searchAbort = null;

    function revokeCoverBlobs() {
        coverBlobs.forEach(function (u) { URL.revokeObjectURL(u); });
        coverBlobs = [];
    }

    // JSON endpoints on the worker (not the generic proxy): /search?q=… and
    // /series?slug=… — both routes exist in corsproxy (Dec 2026 update).
    function fetchSearchJson(path, params, signal) {
        var u = PROXY + path + '?' + new URLSearchParams(params).toString();
        return fetch(u, { cache: 'no-store', signal: signal || null })
            .then(function (res) {
                if (!res.ok) {
                    return readErrorDetail(res).then(function (detail) {
                        throw appError('SEARCH_HTTP_' + res.status,
                            'HTTP ' + res.status + (detail ? ' — ' + detail : ''));
                    });
                }
                return res.json();
            });
    }

    function restartSearchAbort() {
        if (searchAbort) searchAbort.abort();
        searchAbort = new AbortController();
        return searchAbort.signal;
    }

    function setSearchStatus(message, kind) {
        searchStatus.hidden = !message;
        searchStatus.textContent = message || '';
        searchStatus.classList.toggle('err', kind === 'err');
    }

    function loadCover(img, url, fallbackText) {
        fetch(buildProxyUrl(url, APP_REFERER), { cache: 'no-store' })
            .then(function (res) { return res.ok ? res.blob() : null; })
            .then(function (blob) {
                if (!blob) throw new Error('cover unavailable');
                var u = URL.createObjectURL(blob);
                coverBlobs.push(u);
                img.addEventListener('error', function () {
                    swapCoverPlaceholder(img, fallbackText);
                }, { once: true });
                img.src = u;
            })
            .catch(function () { swapCoverPlaceholder(img, fallbackText); });
    }

    function swapCoverPlaceholder(img, text) {
        if (img.parentNode && img.parentNode.classList.contains('search-cover-ph')) return;
        var ph = document.createElement('span');
        ph.className = 'search-cover search-cover-ph';
        ph.textContent = text;
        img.parentNode.replaceChild(ph, img);
    }

    function renderSearchWorks(works, query) {
        revokeCoverBlobs();
        searchList.textContent = '';
        searchList.hidden = false;
        searchBack.hidden = true;
        if (!works.length) {
            setSearchStatus('No results for "' + query + '".', 'err');
            return;
        }
        setSearchStatus(works.length + (works.length === 1 ? ' result' : ' results') + ' for "' + query + '"');
        works.forEach(function (w) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'search-item';
            var cover;
            if (w.cover) {
                cover = document.createElement('img');
                cover.className = 'search-cover';
                cover.width = 40;
                cover.height = 54;
                cover.alt = '';
                loadCover(cover, w.cover, w.title.charAt(0) || '?');
            } else {
                cover = document.createElement('span');
                cover.className = 'search-cover search-cover-ph';
                cover.textContent = w.title.charAt(0) || '?';
            }
            var main = document.createElement('span');
            main.className = 'search-item-main';
            var title = document.createElement('span');
            title.className = 'search-item-title';
            title.textContent = w.title;
            var sub = document.createElement('span');
            sub.className = 'search-item-sub';
            sub.textContent = 'twmanga · ' + w.slug;
            main.appendChild(title);
            main.appendChild(sub);
            btn.appendChild(cover);
            btn.appendChild(main);
            btn.addEventListener('click', function () { openWorkSeries(w); });
            searchList.appendChild(btn);
        });
    }

    function openWorkSeries(w) {
        if (searchBusy) return;
        searchBusy = true;
        searchBtn.disabled = true;
        searchList.hidden = true;
        searchBack.hidden = true;
        setSearchStatus('Loading chapters for "' + w.title + '"…');
        var signal = restartSearchAbort();
        fetchSearchJson('/series', { slug: w.slug }, signal)
            .then(function (data) {
                var chapters = (data && data.chapters) || [];
                if (!chapters.length) {
                    searchList.hidden = false;
                    searchBack.hidden = !lastSearchWorks;
                    openWork = null;
                    setSearchStatus('No chapters found on this page.', 'err');
                    return;
                }
                openWork = { slug: w.slug, title: (data && data.title) || w.title, chapters: chapters };
                renderSearchChapters(openWork);
            })
            .catch(function (err) {
                if (err && err.name === 'AbortError') return;
                searchList.hidden = false;
                searchBack.hidden = !lastSearchWorks;
                openWork = null;
                setSearchStatus('Failed to load chapters' + (err && err.message ? ' — ' + err.message : '') + '.', 'err');
            })
            .then(function () {
                searchBusy = false;
                searchBtn.disabled = false;
            });
    }

    function renderSearchChapters(work) {
        revokeCoverBlobs();
        searchList.textContent = '';
        searchList.hidden = false;
        searchBack.hidden = false;
        setSearchStatus(work.title + ' · ' + work.chapters.length + (work.chapters.length === 1 ? ' chapter' : ' chapters') + ' (newest first)');
        var total = work.chapters.length;
        work.chapters.forEach(function (ch, i) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'search-item';
            var num = document.createElement('span');
            num.className = 'search-item-num';
            num.textContent = String(total - i);
            var main = document.createElement('span');
            main.className = 'search-item-main';
            var title = document.createElement('span');
            title.className = 'search-item-title';
            title.textContent = ch.title || ('Chapter ' + (total - i));
            main.appendChild(title);
            btn.appendChild(num);
            btn.appendChild(main);
            btn.addEventListener('click', function () { pickChapter(ch, work); });
            searchList.appendChild(btn);
        });
    }

    function pickChapter(chapter, work) {
        urlInput.value = chapter.url;
        urlInput.removeAttribute('aria-invalid');
        urlInput.classList.remove('shake');
        updateDownloadBtn();
        log('Chapter selected: ' + work.title + ' ' + (chapter.title || ''), 'ok');
        // URL filled in — switch back to the URL tab so the Download button is visible.
        switchTab('url');
        urlInput.scrollIntoView({ block: 'center' });
        urlInput.focus({ preventScroll: true });
    }

    function onSearchSubmit(e) {
        e.preventDefault();
        var q = searchInput.value.trim();
        if (!q) {
            setSearchStatus('Type a comic title first.', 'err');
            return;
        }
        if (searchBusy) return;
        searchBusy = true;
        searchBtn.disabled = true;
        searchList.hidden = true;
        searchBack.hidden = true;
        setSearchStatus('Searching for "' + q + '"…');
        lastSearchQuery = q;
        var signal = restartSearchAbort();
        fetchSearchJson('/search', { source: 'twmanga', q: q }, signal)
            .then(function (data) {
                var works = (data && data.results) || [];
                lastSearchWorks = works;
                renderSearchWorks(works, q);
            })
            .catch(function (err) {
                if (err && err.name === 'AbortError') return;
                lastSearchWorks = null;
                setSearchStatus('Search failed' + (err && err.message ? ' — ' + err.message : '') + '.', 'err');
            })
            .then(function () {
                searchBusy = false;
                searchBtn.disabled = false;
            });
    }

    function initSearch() {
        if (!searchForm) return;
        searchForm.addEventListener('submit', onSearchSubmit);
        searchBack.addEventListener('click', function () {
            if (!lastSearchWorks) return;
            openWork = null;
            renderSearchWorks(lastSearchWorks, lastSearchQuery);
        });
    }

    // ============================================================
    // EVENTS
    // ============================================================
    function init() {
        loadSavedSettings();
        updateOnlineStatus();
        initTabs();
        initSearch();
        document.querySelectorAll('.report-tools .chip').forEach(function (chip) { chip.dataset.label = chip.textContent.trim(); });
        renderReport();

        downloadForm.addEventListener('submit', startDownload);
        resetBtn.addEventListener('click', resetUI);
        if (logToggle) logToggle.addEventListener('click', function () { toggleLog(); });
        formAlertRetry.addEventListener('click', handleAlertRetry);
        formAlertClose.addEventListener('click', function () { hideAlert(); });
        urlInput.addEventListener('input', function () {
            if (urlInput.getAttribute('aria-invalid') === 'true') {
                urlInput.removeAttribute('aria-invalid');
                hideAlert('input');
            }
        });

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

        $('reportLink').addEventListener('click', function () {
            hideAlert('report');
            resetReportValidation();
            openModal(reportModal, $('reportLink'));
        });
        $('closeReportBtn').addEventListener('click', function () { reportModal.close(); });
        reportModal.addEventListener('close', function () {
            hideReportFeedback();
            if (lastModalTrigger) lastModalTrigger.focus();
        });
        $('reportIssue').addEventListener('input', function () {
            resetReportValidation();
        });
        $('submitReportBtn').addEventListener('click', async function () {
            if (!validateReportForm()) { $('reportIssue').focus(); return; }
            var button = $('submitReportBtn');
            hideReportFeedback();
            button.disabled = true;
            button.setAttribute('aria-busy', 'true');
            button.textContent = 'Sending…';
            try {
                await sendReportToDiscord($('reportNickname').value.trim(), $('reportIssue').value.trim());
                $('reportNickname').value = '';
                $('reportIssue').value = '';
                resetReportValidation();
                reportModal.close();
                log('Report sent. Thank you!', 'ok');
                showAlert('report', 'Report sent. Thank you!', { kind: 'ok' });
            } catch (e) {
                showReportFeedback(describeReportError(e), 'err');
                log('Failed to send report: ' + ((e && e.message) || e), 'err');
            } finally {
                button.disabled = false;
                button.removeAttribute('aria-busy');
                button.textContent = 'Send report';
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
