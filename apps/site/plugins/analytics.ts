import type { Plugin } from 'vite';

/*
 * Optional page analytics (REQ-403, D-1509). The page stays script-free: a call to action
 * carries the HTML `ping` attribute, so the browser posts to /hit/cta/<name> as it follows the
 * link, and Caddy counts page loads and pings in its own access log. No cookie, no storage, no
 * identifier and no other origin, so the strict CSP holds unchanged (`connect-src 'self'`).
 */

/** The calls to action that are counted. The page marks each one with `data-cta`. */
export const CTAS = ['nav-docs', 'nav-source', 'hero-see-it-run', 'hero-docs'] as const;
export type Cta = (typeof CTAS)[number];

export const HIT_PATH = '/hit/cta/';

/** Read once at build time. Off unless set to `on`; any other value fails the build. */
export function siteAnalytics(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.RELAY_SITE_ANALYTICS ?? 'off';
  if (value !== 'on' && value !== 'off') {
    throw new Error(`RELAY_SITE_ANALYTICS must be "on" or "off", got "${value}"`);
  }
  return value === 'on';
}

const isCta = (name: string): name is Cta => CTAS.some((cta) => cta === name);

/** Adds the ping to every marked link when analytics is on; otherwise the page is unchanged. */
export function addPings(html: string, enabled: boolean): string {
  const seen = new Set<string>();
  const out = html.replace(/\sdata-cta="([^"]*)"/g, (match, name: string) => {
    if (!isCta(name)) throw new Error(`data-cta="${name}" isn't a known call to action`);
    if (seen.has(name)) throw new Error(`data-cta="${name}" is used twice`);
    seen.add(name);
    return enabled ? `${match} ping="${HIT_PATH}${name}"` : match;
  });
  const missing = CTAS.filter((cta) => !seen.has(cta));
  if (missing.length > 0) throw new Error(`no link carries data-cta for ${missing.join(', ')}`);
  return out;
}

export function analytics(enabled: boolean): Plugin {
  return {
    name: 'relay-site-analytics',
    // The CTAs live on the landing page; the proof page has none (REQ-594).
    transformIndexHtml: {
      order: 'pre',
      handler: (html, ctx) => (ctx.path === '/index.html' ? addPings(html, enabled) : html),
    },
  };
}
