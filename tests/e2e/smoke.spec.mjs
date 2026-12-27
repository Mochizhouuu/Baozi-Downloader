import test, { expect } from '@playwright/test';
import JSZip from 'jszip';
import { readFile } from 'node:fs/promises';
import {
    APP_REFERER,
    CHAPTER_URL,
    chapterHtml,
    installNetworkStub,
    makeNoisePng,
    trackPageHealth,
    waitForEngineReady
} from './helpers.mjs';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function openApp(context, page, options = {}) {
    const network = await installNetworkStub(context, options);
    const health = await trackPageHealth(page);
    const response = await page.goto('/');
    return { network, health, response };
}

function fulfillJson(route, cors, status, payload) {
    return route.fulfill({
        status,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify(payload)
    });
}

test('halaman memuat dengan CSP enforced dan OpenCV siap', async ({ context, page }) => {
    const { health, response } = await openApp(context, page);
    expect(response.status()).toBe(200);
    const headers = response.headers();
    const csp = headers['content-security-policy'] || '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).toContain("'unsafe-eval'");
    expect(csp).not.toContain("'unsafe-inline'");
    expect(headers['content-security-policy-report-only']).toBeUndefined();
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');

    await expect(page).toHaveTitle(/Baozi Downloader/);
    await expect(page.locator('#chapterUrl')).toBeVisible();
    await waitForEngineReady(page);
    await expect(page.locator('#engineTagText')).toContainText(/OpenCV: ready \(\d+\)/);
    await expect(page.locator('#downloadBtn')).toBeEnabled();
    await expect(page.locator('#formAlert')).toBeHidden();
    expect(await health.cspViolations()).toEqual([]);
    expect(health.pageErrors).toEqual([]);
});

test('URL tidak didukung menampilkan pesan inline tanpa dialog native', async ({ context, page }) => {
    const { health } = await openApp(context, page);
    await waitForEngineReady(page);
    const dialogs = [];
    page.on('dialog', async (dialog) => {
        dialogs.push(dialog.message());
        await dialog.dismiss();
    });

    await page.locator('#chapterUrl').fill('https://evil.example.com/comic/chapter/a/b.html');
    await page.locator('#downloadBtn').click();
    const alert = page.locator('#formAlert');
    await expect(alert).toBeVisible();
    await expect(page.locator('#formAlertText')).toContainText('tidak didukung');
    await expect(page.locator('#formAlertText')).toContainText('evil.example.com');
    await expect(page.locator('#formAlertRetry')).toBeHidden();
    await expect(page.locator('#chapterUrl')).toHaveAttribute('aria-invalid', 'true');
    expect(dialogs).toEqual([]);

    await page.locator('#chapterUrl').fill(CHAPTER_URL);
    await expect(alert).toBeHidden();
    await expect(page.locator('#chapterUrl')).not.toHaveAttribute('aria-invalid', 'true');
    expect(await health.cspViolations()).toEqual([]);
});

test('tema dan sensitivitas tersimpan di localStorage', async ({ context, page }) => {
    await openApp(context, page);
    const html = page.locator('html');
    const meta = page.locator('meta[name="theme-color"]');
    expect(await html.getAttribute('data-theme')).toBeNull();
    await expect(meta).toHaveAttribute('content', '#f4f1ec');

    await page.locator('#themeBtn').click();
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await expect(meta).toHaveAttribute('content', '#141210');
    expect(await page.evaluate(() => localStorage.getItem('baozi_theme'))).toBe('dark');

    await page.reload();
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await expect(meta).toHaveAttribute('content', '#141210');

    await page.locator('#themeBtn').click();
    await expect(html).toHaveAttribute('data-theme', 'light');
    await expect(meta).toHaveAttribute('content', '#f4f1ec');

    await page.locator('#settingsBtn').click();
    await expect(page.locator('#settingsModal')).toHaveAttribute('open', '');
    await expect(page.locator('#sensitivitySelect')).toHaveValue('0.58');
    await page.locator('#sensitivitySelect').selectOption('0.70');
    await page.locator('#saveSettingsBtn').click();
    await expect(page.locator('#settingsModal')).not.toHaveAttribute('open', '');
    expect(await page.evaluate(() => localStorage.getItem('baozi_opencv_threshold'))).toBe('0.7');
    await expect(page.locator('#logBox')).toContainText('Pengaturan disimpan');

    await page.reload();
    await page.locator('#settingsBtn').click();
    await expect(page.locator('#sensitivitySelect')).toHaveValue('0.70');
    await page.locator('#closeSettingsBtn').click();
});

test('form laporan memvalidasi input dan menangani respons sukses/gagal', async ({ context, page }) => {
    let reportMode = 'success';
    const { network, health } = await openApp(context, page, {
        proxyHandler: async (route, entry, cors) => {
            if (entry.request.method() !== 'POST' || entry.url.pathname !== '/report') return false;
            if (reportMode === 'success') {
                await fulfillJson(route, cors, 200, { ok: true });
            } else {
                await fulfillJson(route, cors, 429, { error: 'rate limited' });
            }
            return true;
        }
    });

    await page.locator('#reportLink').click();
    await expect(page.locator('#reportModal')).toHaveAttribute('open', '');
    await page.locator('#reportIssue').fill('abc');
    await page.locator('#submitReportBtn').click();
    await expect(page.locator('#issueError')).toBeVisible();
    await expect(page.locator('#reportIssue')).toHaveAttribute('aria-invalid', 'true');
    expect(network.proxyRequests.filter((e) => e.request.method() === 'POST')).toHaveLength(0);

    await page.locator('#reportIssue').fill('Halaman 2 terpotong salah');
    await expect(page.locator('#issueError')).toBeHidden();
    await page.locator('#reportNickname').fill('Tester');
    await page.locator('#submitReportBtn').click();

    const alert = page.locator('#formAlert');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveClass(/\bok\b/);
    await expect(page.locator('#formAlertText')).toContainText('Laporan terkirim');
    await expect(page.locator('#reportModal')).not.toHaveAttribute('open', '');

    const posts = network.proxyRequests.filter((e) => e.request.method() === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].url.pathname).toBe('/report');
    const payload = JSON.parse(posts[0].postData);
    expect(payload).toMatchObject({ nickname: 'Tester', issue: 'Halaman 2 terpotong salah' });
    expect(payload.timestamp).toBeTruthy();

    reportMode = 'fail';
    await page.locator('#reportLink').click();
    await page.locator('#reportIssue').fill('Laporan kedua untuk uji gagal');
    await page.locator('#submitReportBtn').click();
    await expect(page.locator('#reportFeedback')).toBeVisible();
    await expect(page.locator('#reportFeedback')).toContainText('Terlalu banyak laporan');
    await expect(page.locator('#reportModal')).toHaveAttribute('open', '');
    await page.locator('#closeReportBtn').click();
    await expect(page.locator('#reportModal')).not.toHaveAttribute('open', '');
    expect(await health.cspViolations()).toEqual([]);
    expect(health.pageErrors).toEqual([]);
});

test('alur unduh chapter dengan proxy tiruan menghasilkan ZIP berisi halaman', async ({ context, page }, testInfo) => {
    const pngCache = new Map();
    const { network, health } = await openApp(context, page, {
        proxyHandler: async (route, entry, cors) => {
            if (!entry.target) return false;
            if (/\/comic\/chapter\//.test(entry.target.pathname)) {
                await route.fulfill({ status: 200, headers: cors, contentType: 'text/html; charset=utf-8', body: chapterHtml('Chapter Uji') });
                return true;
            }
            if (entry.target.hostname === 'static-tw.baozimh.com') {
                let body = pngCache.get(entry.target.pathname);
                if (!body) {
                    body = makeNoisePng(320, 480, entry.target.pathname.endsWith('2.png') ? 2 : 1);
                    pngCache.set(entry.target.pathname, body);
                }
                await route.fulfill({ status: 200, headers: cors, contentType: 'image/png', body });
                return true;
            }
            return false;
        }
    });
    await waitForEngineReady(page);

    await page.locator('#chapterUrl').fill(CHAPTER_URL);
    const downloadPromise = page.waitForEvent('download', { timeout: 90000 });
    await page.locator('#downloadBtn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('Chapter Uji.zip');

    const zipPath = testInfo.outputPath('chapter-uji.zip');
    await download.saveAs(zipPath);
    const zip = await JSZip.loadAsync(await readFile(zipPath));
    expect(Object.keys(zip.files).sort()).toEqual(['001.png', '002.png']);
    const first = await zip.file('001.png').async('nodebuffer');
    expect(first.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    const second = await zip.file('002.png').async('nodebuffer');
    expect(second.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(first.equals(second)).toBe(false);

    await expect(page.locator('#reportSection')).toBeVisible();
    await expect(page.locator('#reportSummary')).toContainText('2 halaman');
    await expect(page.locator('#reportSummary')).toContainText('2 utuh');
    await expect(page.locator('#logBox')).toContainText('Selesai: 2 tersimpan');
    await expect(page.locator('#logBox')).toContainText('ZIP tersimpan sebagai "Chapter Uji.zip"');
    await expect(page.locator('#formAlert')).toBeVisible();
    await expect(page.locator('#formAlert')).toHaveClass(/\bok\b/);
    await expect(page.locator('#formAlertText')).toContainText('tersimpan di perangkatmu');
    await expect(page.locator('#downloadBtn')).toBeEnabled();

    const targets = network.proxyRequests.filter((e) => e.target);
    expect(targets.filter((e) => e.target.hostname === 'static-tw.baozimh.com')).toHaveLength(2);
    expect(targets.filter((e) => /\/comic\/chapter\//.test(e.target.pathname))).toHaveLength(1);
    for (const entry of targets) expect(entry.referer).toBe(APP_REFERER);
    expect(await health.cspViolations()).toEqual([]);
    expect(health.pageErrors).toEqual([]);
});

test('kegagalan proxy menampilkan error dan tombol coba lagi memulihkan unduhan', async ({ context, page }) => {
    let fail = true;
    const okPng = makeNoisePng(320, 480, 7);
    const { network, health } = await openApp(context, page, {
        proxyHandler: async (route, entry, cors) => {
            if (!entry.target) return false;
            if (fail) {
                await fulfillJson(route, cors, 502, { error: 'uji gagal' });
                return true;
            }
            if (/\/comic\/chapter\//.test(entry.target.pathname)) {
                await route.fulfill({ status: 200, headers: cors, contentType: 'text/html; charset=utf-8', body: chapterHtml('Chapter Ulang') });
                return true;
            }
            if (entry.target.hostname === 'static-tw.baozimh.com') {
                await route.fulfill({ status: 200, headers: cors, contentType: 'image/png', body: okPng });
                return true;
            }
            return false;
        }
    });
    await waitForEngineReady(page);

    await page.locator('#chapterUrl').fill(CHAPTER_URL);
    await page.locator('#downloadBtn').click();
    const alert = page.locator('#formAlert');
    await expect(alert).toBeVisible({ timeout: 30000 });
    await expect(page.locator('#formAlertText')).toContainText('Gagal mengambil halaman chapter');
    await expect(page.locator('#formAlertRetry')).toBeVisible();
    await expect(page.locator('#downloadBtn')).toBeEnabled();
    expect(network.proxyRequests.filter((e) => e.target).length).toBeGreaterThanOrEqual(2);

    fail = false;
    const downloadPromise = page.waitForEvent('download', { timeout: 90000 });
    await page.locator('#formAlertRetry').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('Chapter Ulang.zip');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveClass(/\bok\b/);
    await expect(page.locator('#formAlertText')).toContainText('tersimpan di perangkatmu');
    await expect(page.locator('#logBox')).toContainText('Selesai: 2 tersimpan');
    expect(await health.cspViolations()).toEqual([]);
    expect(health.pageErrors).toEqual([]);
});
