import { defineConfig } from '@playwright/test';

// End-to-end tests run against the built app with the production security headers, served by
// `npm run preview:gateway` on https://localhost:8443. Every person signs in with a real email
// code and authenticator code, and an authenticator code cannot be reused within its 30 second
// window, so the suite runs strictly one test at a time.
export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  outputDir: 'test-results',
  use: {
    baseURL: 'https://localhost:8443',
    ignoreHTTPSErrors: true,
    screenshot: 'only-on-failure',
    trace: 'off',
    actionTimeout: 15_000,
    navigationTimeout: 20_000,
  },
  webServer: {
    command: 'npm run build && npm run preview:gateway',
    url: 'https://localhost:8443',
    ignoreHTTPSErrors: true,
    reuseExistingServer: true,
    timeout: 180_000,
  },
});
