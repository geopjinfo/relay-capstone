import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type UserConfig } from 'vite';
import { LAZY_GROUPS, lazyGroupOf } from './bundle-budget.js';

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
  build: {
    sourcemap: true,
    assetsInlineLimit: 0,
    // Each lazy group's modules go into one named chunk, so `pnpm check:bundle` can see that
    // it stays out of the first load and within its budget (REQ-244).
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: LAZY_GROUPS.map((group) => ({
            name: group.name,
            test: (id: string) => lazyGroupOf(id) === group.name,
            // Only the group's own modules: by default Rolldown also pulls in everything they
            // import, React included, and the entry would then load the group's chunk.
            includeDependenciesRecursively: false,
          })),
        },
      },
    },
  },
};

// Vite reads the default export; the named one is for tests.
export default defineConfig(consoleConfig);
