import react from '@vitejs/plugin-react';
import { defineConfig, type UserConfig } from 'vite';

// The contract has no /api prefix, so dev proxies these paths as they are (REQ-042).
export const CONTRACT_ROUTES = ['/workflows', '/runs', '/approvals', '/hooks'] as const;
const API_ORIGIN = 'http://localhost:8080';

export const consoleConfig: UserConfig = {
  // The api serves the build under /console/ (REQ-048, SAD 5.9); dev serves the same path.
  base: '/console/',
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: Object.fromEntries(CONTRACT_ROUTES.map((route) => [route, API_ORIGIN])),
  },
  build: { sourcemap: true },
};

// Vite reads the default export; the named one is for tests.
export default defineConfig(consoleConfig);
