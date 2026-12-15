import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Two projects, selected by the npm scripts:
//   unit         pure logic, no network, no database
//   integration  the gateway against the local database and mail catcher (127.0.0.1 only)
export default defineConfig({
  plugins: [react()],
  test: {
    projects: [
      {
        extends: true,
        test: { name: 'unit', environment: 'node', include: ['tests/unit/**/*.test.ts'] },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          environment: 'node',
          include: ['tests/integration/**/*.test.ts'],
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
