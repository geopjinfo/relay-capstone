import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defaultClientConditions, defineConfig, type Plugin, type UserConfig } from 'vite';
import { LAZY_GROUPS, lazyGroupOf } from './bundle-budget.js';

// The contract has no /api prefix, so dev proxies these paths as they are (REQ-042).
export const CONTRACT_ROUTES = [
  '/workflows',
  '/workspace',
  '/runs',
  '/approvals',
  '/hooks',
  '/ops/flags',
  '/admin/features',
  '/auth',
  '/events',
  '/api-keys',
  '/audit-events',
  '/catalog',
  '/sandbox',
  '/templates',
  '/secrets',
  '/settings/retention',
  '/settings/runtime',
  '/data/erasure',
  '/webhooks',
] as const;
const API_ORIGIN = 'http://localhost:8080';
const BASE = '/console/';

/**
 * Preloads the Latin Plex Sans file, the only face every page needs before first paint
 * (REQ-302). Mono and Latin Extended load when text needs them, so they aren't preloaded.
 */
export function preloadSansFont(): Plugin {
  return {
    name: 'relay-preload-sans',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(_html, ctx) {
        const file = Object.keys(ctx.bundle ?? {}).find((f) =>
          /(^|\/)ibm-plex-sans-latin-wght-normal-[^/]+\.woff2$/.test(f),
        );
        if (file === undefined) return [];
        // Fonts are fetched in CORS mode, so the preload needs crossorigin to be reused.
        const attrs = { rel: 'preload', href: BASE + file, as: 'font', type: 'font/woff2' };
        return [{ tag: 'link', attrs: { ...attrs, crossorigin: true }, injectTo: 'head' }];
      },
    },
  };
}

export const consoleConfig: UserConfig = {
  // The api serves the build under /console/ (SAD 5.9, REQ-048); dev uses the same base.
  base: BASE,
  resolve: { conditions: ['@relay/source', ...defaultClientConditions] },
  // Tailwind runs at build time only and emits a static stylesheet (REQ-240, ADR-0002).
  plugins: [react(), tailwindcss(), preloadSansFont()],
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
