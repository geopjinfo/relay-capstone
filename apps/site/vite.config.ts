import { fileURLToPath } from 'node:url';
import { defineConfig, type UserConfig } from 'vite';
import { analytics, siteAnalytics } from './plugins/analytics.js';
import { seo, siteUrl } from './plugins/seo.js';
import { templateShowcase } from './plugins/templates.js';
import { tryLink, tryUrl } from './plugins/try-link.js';

// A static page: HTML and one stylesheet, no framework (REQ-390, D-580). Caddy serves dist/ at /.
export const siteConfig: UserConfig = {
  base: '/',
  // Absolute URLs for previews and search come from RELAY_SITE_URL at build time (REQ-400).
  // "Try it" links to a hosted trial only when RELAY_SITE_TRY_URL names one (REQ-486).
  // Off unless RELAY_SITE_ANALYTICS=on: the links then carry a same-origin ping (REQ-403).
  // The template cards are recorded into index.html (D-1758); this ships their thumbnails.
  plugins: [tryLink(tryUrl()), templateShowcase(), seo(siteUrl()), analytics(siteAnalytics())],
  // Fonts and tokens come from the console's stylesheets, so the two never drift (D-580).
  server: { fs: { allow: ['..', '../../node_modules'] } },
  // No data: URIs: default-src 'self' blocks them, so every asset ships as its own file.
  // Two pages: the landing page and the proof page its claims link to (REQ-594).
  build: {
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    rolldownOptions: {
      input: {
        index: fileURLToPath(new URL('index.html', import.meta.url)),
        proof: fileURLToPath(new URL('proof.html', import.meta.url)),
      },
    },
  },
};

export default defineConfig(siteConfig);
