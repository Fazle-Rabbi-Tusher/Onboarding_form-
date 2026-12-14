import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The browser bundle holds no secrets and no environment values at all: every call goes to
// the same-origin /api gateway. Do not add VITE_* variables.
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@shared': fileURLToPath(new URL('./shared', import.meta.url)) } },
  envPrefix: 'PORTAL_PUBLIC_NEVER_SET_',
  build: {
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    rollupOptions: { output: { manualChunks: undefined } },
  },
});
