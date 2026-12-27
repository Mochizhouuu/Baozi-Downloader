import { defineConfig } from '@playwright/test';

export default defineConfig({
    testDir: './tests/e2e',
    testMatch: '**/*.spec.mjs',
    outputDir: './tests/artifacts/test-results',
    timeout: 120000,
    expect: { timeout: 15000 },
    fullyParallel: false,
    workers: 1,
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 1 : 0,
    reporter: [
        ['list'],
        ['html', { open: 'never', outputFolder: 'tests/artifacts/playwright-report' }]
    ],
    use: {
        baseURL: 'http://127.0.0.1:4173',
        viewport: { width: 1280, height: 900 },
        colorScheme: 'light',
        locale: 'id-ID',
        timezoneId: 'Asia/Jakarta',
        serviceWorkers: 'block',
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure'
    },
    webServer: {
        command: 'node scripts/serve-site.mjs',
        url: 'http://127.0.0.1:4173/',
        reuseExistingServer: !process.env.CI,
        timeout: 30000,
        env: { PORT: '4173', HOST: '127.0.0.1' }
    }
});
