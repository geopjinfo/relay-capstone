import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { CONSOLE_CSP_STRICT } from '../../../apps/api/src/console.js';
import { analytics } from '../../../apps/site/plugins/analytics.js';
import { seo } from '../../../apps/site/plugins/seo.js';
import { siteConfig } from '../../../apps/site/vite.config.js';

const SITE = fileURLToPath(new URL('../../../apps/site/', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.avif': 'image/avif',
  '.webp': 'image/webp',
};

export interface SiteServer {
  readonly url: string;
  /** Paths the page pinged, in order (REQ-403); empty unless built with analytics on. */
  readonly hits: string[];
  close(): Promise<void>;
}

/** Builds the landing page and serves it with the headers Caddy sends that matter here. */
export async function serveSite(options: { analytics?: boolean } = {}): Promise<SiteServer> {
  const outDir = mkdtempSync(join(tmpdir(), 'relay-site-'));
  await build({
    ...siteConfig,
    plugins: [seo('http://127.0.0.1'), analytics(options.analytics ?? false)],
    root: SITE,
    configFile: false,
    logLevel: 'silent',
    build: { ...siteConfig.build, outDir, emptyOutDir: true },
  });
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method === 'POST' && req.url?.startsWith('/hit/cta/') === true) {
      hits.push(req.url);
      res.writeHead(204).end();
      return;
    }
    const path = normalize(new URL(req.url ?? '/', 'http://x').pathname).replace(/^\/+/, '');
    const file = join(outDir, path === '' ? 'index.html' : path);
    try {
      const body = readFileSync(file);
      res.writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'content-security-policy': CONSOLE_CSP_STRICT,
      });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${String(address.port)}/`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          rmSync(outDir, { recursive: true, force: true });
          resolve();
        });
      }),
  };
}
