import { defineConfig, type UserConfig } from 'vite';
import { seo, siteUrl } from './plugins/seo.js';

// A static page: HTML and one stylesheet, no framework (REQ-390, D-580). Caddy serves dist/ at /.
export const siteConfig: UserConfig = {
  base: '/',
  // Absolute URLs for previews and search come from RELAY_SITE_URL at build time (REQ-400).
  plugins: [seo(siteUrl())],
  // Fonts and tokens come from the console's stylesheets, so the two never drift (D-580).
  server: { fs: { allow: ['..', '../../node_modules'] } },
  // No data: URIs: default-src 'self' blocks them, so every asset ships as its own file.
  build: { assetsInlineLimit: 0, cssCodeSplit: false },
};

export default defineConfig(siteConfig);
