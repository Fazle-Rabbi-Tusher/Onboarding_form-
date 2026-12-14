import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Four projects, selected by the npm scripts:
//   unit         pure logic, no network, no database
//   unit-dom     React components under jsdom
//   db           SQL behaviour against the local Supabase database (127.0.0.1 only)
//   integration  the gateway against the real local Auth, REST and Storage services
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
          name: 'unit-dom',
          environment: 'jsdom',
          include: ['tests/unit/**/*.dom.test.tsx'],
          setupFiles: ['tests/helpers/dom-setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'db',
          environment: 'node',
          include: ['tests/db/**/*.test.ts'],
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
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
