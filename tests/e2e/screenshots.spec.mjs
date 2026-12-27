import test, { expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { installNetworkStub, trackPageHealth, waitForEngineReady } from './helpers.mjs';

// Artifacts only: screenshots are uploaded by CI for visual review. The OG
// candidate is a 1200x630 capture for the later V5/OG step; nothing here is
// deployed or referenced by index.html.
const OUT = path.resolve('tests/artifacts');
const SHOTS = path.join(OUT, 'screenshots');
const OG = path.join(OUT, 'og');

test('ambil screenshot desktop, mobile, dan kandidat OG', async ({ context, page }) => {
    test.setTimeout(180000);
    mkdirSync(SHOTS, { recursive: true });
    mkdirSync(OG, { recursive: true });
    await installNetworkStub(context);
    const health = await trackPageHealth(page);

    await page.goto('/');
    await waitForEngineReady(page);
    await page.screenshot({ path: path.join(SHOTS, 'home-desktop-light.png'), fullPage: true, animations: 'disabled' });

    await page.locator('#themeBtn').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ path: path.join(SHOTS, 'home-desktop-dark.png'), fullPage: true, animations: 'disabled' });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#themeBtn').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.screenshot({ path: path.join(SHOTS, 'home-mobile-light.png'), fullPage: true, animations: 'disabled' });

    await page.locator('#themeBtn').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ path: path.join(SHOTS, 'home-mobile-dark.png'), fullPage: true, animations: 'disabled' });

    // Leave the shared localStorage on the default (light) theme before the
    // independent OG capture.
    await page.evaluate(() => localStorage.removeItem('baozi_theme'));

    const og = await context.newPage();
    try {
        await og.setViewportSize({ width: 1200, height: 630 });
        await og.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
        await og.goto('/');
        await waitForEngineReady(og);
        expect(await og.locator('html').getAttribute('data-theme')).toBeNull();
        await og.screenshot({ path: path.join(OG, 'og-image-candidate.png'), animations: 'disabled' });
    } finally {
        await og.close();
    }

    expect(await health.cspViolations()).toEqual([]);
    expect(health.pageErrors).toEqual([]);
});
