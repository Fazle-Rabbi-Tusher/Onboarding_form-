import { defineConfig } from '@playwright/test';

// End-to-end tests run against https://localhost:8443: the dev server if it is already running,
// otherwise the built app with the production security headers. People sign in with a real
// emailed code read from the local mail catcher. Tests run one at a time.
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
    // Step screens fade in; without this the accessibility checks can catch them half-faded.
    contextOptions: { reducedMotion: 'reduce' },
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
