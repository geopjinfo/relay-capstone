import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type UserConfig } from 'vite';

// The contract has no /api prefix, so dev proxies these paths as they are (REQ-042).
export const CONTRACT_ROUTES = ['/workflows', '/runs', '/approvals', '/hooks', '/auth'] as const;
const API_ORIGIN = 'http://localhost:8080';

export const consoleConfig: UserConfig = {
  // The api serves the build under /console/ (SAD 5.9, REQ-048); dev uses the same base.
  base: '/console/',
  // Tailwind runs at build time only and emits a static stylesheet (REQ-240, ADR-0002).
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: Object.fromEntries(CONTRACT_ROUTES.map((route) => [route, API_ORIGIN])),
  },
  // No data: URIs: default-src 'self' blocks them, so every asset ships as its own file (REQ-083).
  build: { sourcemap: true, assetsInlineLimit: 0 },
};

// Vite reads the default export; the named one is for tests.
export default defineConfig(consoleConfig);
