import type { Plugin } from 'vite';
import { Canvas } from './png.js';

/*
 * What search engines and link previews read (REQ-400): absolute URLs for the canonical link,
 * Open Graph and the sitemap, a robots file, and a 1200x630 card drawn at build time with no
 * image tool, so the build needs nothing beyond Node.
 */

export const OG_SIZE = { width: 1200, height: 630 } as const;

/** The public origin the build bakes into absolute URLs; compose serves it on 8085. */
export function siteUrl(env: NodeJS.ProcessEnv = process.env): string {
  // Empty counts as unset: a host that passes every variable as a build argument sends "".
  const raw = env.RELAY_SITE_URL?.trim() ?? '';
  const value = raw === '' ? 'http://127.0.0.1:8085' : raw;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const bare =
    url !== undefined &&
    /^https?:$/.test(url.protocol) &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === '' &&
    url.username === '' &&
    url.password === '' &&
    !value.endsWith('#');
  if (!bare) {
    throw new Error(`RELAY_SITE_URL must be an http(s) origin with no path, got "${value}"`);
  }
  return url.origin;
}

// 5x9 cells, baseline after row 6: just the letters of the wordmark.
const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  r: ['.....', '.....', '#.##.', '##..#', '#....', '#....', '#....', '.....', '.....'],
  e: ['.....', '.....', '.###.', '#...#', '#####', '#....', '.###.', '.....', '.....'],
  l: ['.##..', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.', '.....', '.....'],
  a: ['.....', '.....', '.###.', '....#', '.####', '#...#', '.####', '.....', '.....'],
  y: ['.....', '.....', '#...#', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
};

const INK = '#16171a';
const GRID = '#2a2c33';
const ACCENT = '#b9a1fe';
const TEXT = '#f9fafc';

/** The card: ink ground, the 16 px dotted grid scaled up, the Trace mark plotted in steps. */
export function ogCard(): Buffer {
  const { width, height } = OG_SIZE;
  const c = new Canvas(width, height, INK);
  for (let y = 24; y < height; y += 32)
    for (let x = 24; x < width; x += 32) c.rect(x, y, 3, 3, GRID);
  // The Trace mark: eight steps, like a pen plotter, ending in the run's last node.
  const stroke = 10;
  let x = 640;
  let y = 470;
  for (let step = 0; step < 8; step += 1) {
    c.rect(x, y, 56, stroke, ACCENT);
    x += 56;
    c.rect(x - stroke, y - 36, stroke, 36 + stroke, ACCENT);
    y -= 36;
    if (step % 3 === 2) c.rect(x - 22, y - 12, 24, 24, ACCENT);
  }
  c.rect(x - 26, y - 16, 32, 32, ACCENT);
  // The wordmark, "relay", in square cells like the mono face.
  const cell = 14;
  let gx = 96;
  for (const letter of 'relay') {
    const rows = GLYPHS[letter] ?? [];
    rows.forEach((row, r) => {
      for (let col = 0; col < row.length; col += 1) {
        if (row[col] === '#') c.rect(gx + col * cell, 300 + r * cell, cell, cell, TEXT);
      }
    });
    gx += 6 * cell;
  }
  return c.png();
}

function attr(html: string, pattern: RegExp, what: string): string {
  const value = pattern.exec(html)?.[1];
  if (value === undefined) throw new Error(`index.html has no ${what}`);
  return value;
}

/** Preload, canonical, Open Graph, robots.txt, sitemap.xml and og.png for one origin. */
export function seo(origin: string): Plugin {
  return {
    name: 'relay-site-seo',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const title = attr(html, /<title>([^<]+)<\/title>/, 'title');
        const description = attr(
          html,
          /<meta\s+name="description"\s+content="([^"]+)"/,
          'description',
        );
        const meta = (property: string, content: string) => ({
          tag: 'meta',
          attrs: { property, content },
          injectTo: 'head' as const,
        });
        const font = Object.keys(ctx.bundle ?? {}).find((f) =>
          /(^|\/)ibm-plex-sans-latin-wght-normal-[^/]+\.woff2$/.test(f),
        );
        // The landing page is `/`; the proof page keeps its own path (REQ-594).
        const page = ctx.path === '/index.html' ? '/' : ctx.path;
        return [
          { tag: 'link', attrs: { rel: 'canonical', href: `${origin}${page}` }, injectTo: 'head' },
          meta('og:type', 'website'),
          meta('og:url', `${origin}${page}`),
          meta('og:title', title),
          meta('og:description', description),
          meta('og:image', `${origin}/og.png`),
          meta('og:image:width', String(OG_SIZE.width)),
          meta('og:image:height', String(OG_SIZE.height)),
          meta('og:image:alt', 'The Relay wordmark beside a stepped trace line on a dotted grid'),
          {
            tag: 'meta',
            attrs: { name: 'twitter:card', content: 'summary_large_image' },
            injectTo: 'head',
          },
          // The hero's face, fetched before the stylesheet asks for it; crossorigin so it's reused.
          ...(font === undefined
            ? []
            : [
                {
                  tag: 'link',
                  attrs: {
                    rel: 'preload',
                    href: `/${font}`,
                    as: 'font',
                    type: 'font/woff2',
                    crossorigin: true,
                  },
                  injectTo: 'head' as const,
                },
              ]),
        ];
      },
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'og.png', source: ogCard() });
      this.emitFile({
        type: 'asset',
        fileName: 'robots.txt',
        source: `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`,
      });
      this.emitFile({
        type: 'asset',
        fileName: 'sitemap.xml',
        source: [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          `  <url><loc>${origin}/</loc></url>`,
          '</urlset>',
          '',
        ].join('\n'),
      });
    },
  };
}
