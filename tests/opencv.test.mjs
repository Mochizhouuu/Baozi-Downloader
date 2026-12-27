import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The package is "type": "module", so a plain require() would parse the UMD
// bundle as ESM. Evaluate it with a tiny CommonJS shim instead.
const opencvPath = fileURLToPath(new URL('../public/opencv/opencv.js', import.meta.url));
const opencvSource = readFileSync(opencvPath, 'utf8');
const opencvModule = { exports: {} };
new Function('module', 'exports', 'require', '__dirname', '__filename', opencvSource + '\n//# sourceURL=public/opencv/opencv.js')(
    opencvModule,
    opencvModule.exports,
    createRequire(import.meta.url),
    path.dirname(opencvPath),
    opencvPath
);
const cv = opencvModule.exports;

async function waitForRuntime(timeoutMs = 45000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const probe = new cv.Mat();
            probe.delete();
            return;
        } catch (e) {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    }
    throw new Error('OpenCV runtime did not initialize in time');
}

// Guards the vendored OpenCV.js upgrade: every OpenCV symbol used by
// public/assets/app.js must exist and work on a synthetic image.
test('vendored OpenCV.js initializes and supports banner detection APIs', async () => {
    await waitForRuntime();
    const W = 320, H = 420;
    const mats = [];
    const keep = (mat) => { mats.push(mat); return mat; };
    try {
        const rgba = keep(cv.matFromArray(H, W, cv.CV_8UC4, new Array(W * H * 4).fill(200)));
        const gray = keep(new cv.Mat());
        cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
        assert.equal(gray.rows, H);
        assert.equal(gray.cols, W);

        const raw = keep(new cv.Mat());
        const equalized = keep(new cv.Mat());
        const blurred = keep(new cv.Mat());
        const edge = keep(new cv.Mat());
        cv.resize(gray, raw, new cv.Size(300, 400), 0, 0, cv.INTER_AREA);
        cv.equalizeHist(raw, equalized);
        cv.GaussianBlur(equalized, blurred, new cv.Size(3, 3), 0, 0, cv.BORDER_DEFAULT);
        cv.Canny(blurred, edge, 45, 135);
        assert.equal(edge.rows, 400);

        const mask = keep(new cv.Mat());
        const kernel5 = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)));
        cv.threshold(raw, mask, 246, 255, cv.THRESH_BINARY_INV);
        cv.dilate(mask, mask, kernel5);

        const dark = keep(new cv.Mat());
        const kernel3 = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
        cv.threshold(raw, dark, 135, 255, cv.THRESH_BINARY_INV);
        cv.morphologyEx(dark, dark, cv.MORPH_OPEN, kernel3);
        cv.dilate(dark, dark, kernel3);

        const mean = keep(new cv.Mat());
        const std = keep(new cv.Mat());
        cv.meanStdDev(equalized, mean, std);
        assert.ok(Number.isFinite(std.doubleAt(0, 0)));

        const result = keep(new cv.Mat());
        cv.matchTemplate(equalized, equalized, result, cv.TM_CCOEFF_NORMED);
        const loc = cv.minMaxLoc(result);
        assert.ok(loc.maxVal > 0.99, 'self matchTemplate should score 1, got ' + loc.maxVal);

        const diff = keep(new cv.Mat());
        cv.absdiff(raw, equalized, diff);
        assert.equal(typeof cv.mean(diff)[0], 'number');
        assert.equal(typeof cv.mean(diff, mask)[0], 'number');

        const inter = keep(new cv.Mat());
        const union = keep(new cv.Mat());
        cv.bitwise_and(mask, mask, inter);
        cv.bitwise_or(mask, mask, union);
        assert.equal(typeof cv.countNonZero(inter), 'number');
        assert.equal(cv.countNonZero(union), cv.countNonZero(mask));

        const flipped = keep(new cv.Mat());
        cv.flip(raw, flipped, 1);
        const half = Math.floor(raw.cols / 2);
        const left = keep(raw.roi(new cv.Rect(0, 0, half, raw.rows)));
        const right = keep(raw.roi(new cv.Rect(raw.cols - half, 0, half, raw.rows)));
        assert.equal(left.cols, half);
        assert.equal(right.cols, half);

        const full = keep(cv.matFromArray(200, 320, cv.CV_8UC1, new Array(200 * 320).fill(255)));
        const white = keep(new cv.Mat());
        cv.threshold(full, white, 245, 255, cv.THRESH_BINARY);
        assert.equal(cv.countNonZero(white) / (200 * 320), 1);
    } finally {
        for (const mat of mats) {
            try { mat.delete(); } catch (e) {}
        }
    }
});
