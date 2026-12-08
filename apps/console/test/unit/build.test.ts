import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProxyOptions } from 'vite';
import * as z from '@relay/contract/browser-zod';
import { afterAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { checkBundle } from '../../../../scripts/check-bundle-size.mjs';
import { CONTRACT_ROUTES, consoleConfig } from '../../vite.config.js';

const buildInChild = promisify(execFile);
const consoleDir = fileURLToPath(new URL('../..', import.meta.url));
const outDir = mkdtempSync(join(tmpdir(), 'relay-console-'));
const fixtures: string[] = [];
afterAll(() => {
  for (const dir of [outDir, ...fixtures]) rmSync(dir, { recursive: true, force: true });
});

/** Each createElement('style') in the bundle that isn't React DOM's style-resource path. */
function foreignStyleCreates(js: string): string[] {
  return [...js.matchAll(/createElement\(\s*["'`]style["'`]\s*\)/g)]
    .filter((m) => !js.slice(Math.max(0, m.index - 300), m.index).includes('data-precedence'))
    .map((m) => js.slice(Math.max(0, m.index - 80), m.index + 40));
}

describe('console build', () => {
  it('REQ-203a: the style-tag check catches every quote style and allows only React DOM resources', () => {
    for (const q of ['"', "'", '`'])
      expect(foreignStyleCreates(`x=document.createElement(${q}style${q});`)).toHaveLength(1);
    const reactResource =
      'a=S({},n,{"data-href":n.href,"data-precedence":n.precedence});r=e.createElement(`style`)';
    expect(foreignStyleCreates(reactResource)).toEqual([]);
    expect(foreignStyleCreates('createElement(`div`);createElement("styles")')).toEqual([]);
  });

  it('REQ-042: vite build emits the console', async () => {
    const vite = join(consoleDir, 'node_modules', 'vite', 'bin', 'vite.js');
    // Vitest sets NODE_ENV=test, which would give React's development build; ship what ships.
    await buildInChild(
      process.execPath,
      [vite, 'build', '--outDir', outDir, '--emptyOutDir', '--manifest'],
      {
        cwd: consoleDir,
        env: { ...process.env, NODE_ENV: 'production' },
      },
    );
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    expect(html).toMatch(/<script type="module"[^>]+src="\/console\/assets\/[^"]+\.js"/);
    expect(existsSync(join(outDir, 'assets'))).toBe(true);
  }, 60_000);

  it('REQ-548: the support desk production chunk is absent from the initial load', () => {
    const files = readdirSync(join(outDir, 'assets'));
    const chunks = files.filter((file) => /^support-desk-[A-Za-z0-9_-]{8}\.js$/.test(file));
    expect(chunks).toHaveLength(1);
    expect(readFileSync(join(outDir, 'assets', chunks[0] ?? ''), 'utf8')).toContain(
      'Draft check passed.',
    );
    const manifest = z
      .record(
        z.string(),
        z.object({
          file: z.string(),
          isEntry: z.optional(z.boolean()),
          imports: z.optional(z.array(z.string())),
        }),
      )
      .parse(JSON.parse(readFileSync(join(outDir, '.vite', 'manifest.json'), 'utf8')));
    const entry = Object.keys(manifest).find((name) => manifest[name]?.isEntry);
    expect(entry).toBeDefined();
    const visited = new Set<string>();
    const eager = [entry ?? ''];
    while (eager.length > 0) {
      const name = eager.pop();
      if (name === undefined || visited.has(name)) continue;
      visited.add(name);
      const chunk = manifest[name];
      expect(chunk).toBeDefined();
      expect(chunk?.file.split('/').at(-1)).not.toBe(chunks[0]);
      eager.push(...(chunk?.imports ?? []));
    }
    expect(checkBundle(outDir).failures).toEqual([]);
  });

  it('REQ-342: the template gallery loads without the builder chunk', () => {
    const manifest = z
      .record(z.string(), z.object({ file: z.string(), imports: z.optional(z.array(z.string())) }))
      .parse(JSON.parse(readFileSync(join(outDir, '.vite', 'manifest.json'), 'utf8')));
    const page = 'src/routes/templates-page.tsx';
    expect(manifest[page]).toBeDefined();
    const loaded = new Set<string>();
    const pending = [page];
    while (pending.length > 0) {
      const name = pending.pop();
      if (name === undefined || loaded.has(name)) continue;
      loaded.add(name);
      pending.push(...(manifest[name]?.imports ?? []));
    }
    const files = [...loaded].map((name) => manifest[name]?.file ?? '');
    expect(files.filter((f) => /(^|\/)builder-[A-Za-z0-9_-]{8}\.js$/.test(f))).toEqual([]);
  });

  it('REQ-038: the bundle carries no VITE_ variable and no demo token', () => {
    const files = readdirSync(join(outDir, 'assets')).filter((f) => f.endsWith('.js'));
    expect(files.length).toBeGreaterThan(0);
    const bundle = files.map((f) => readFileSync(join(outDir, 'assets', f), 'utf8')).join('\n');
    expect(bundle).not.toMatch(/VITE_/);
    // The .env.example placeholder and the tokens the component tests type.
    for (const token of ['change-me', 'demo-token', 'test-token'])
      expect(bundle).not.toContain(token);
    expect(bundle).not.toMatch(/Bearer [A-Za-z0-9]/);
  });

  it('REQ-038: no console source reads a VITE_ variable, which Vite would inline as a literal', () => {
    const sources = readdirSync(join(consoleDir, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => readFileSync(join(consoleDir, 'src', f), 'utf8'));
    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources) expect(source).not.toMatch(/import\.meta\.env/);
  });

  it('REQ-042: pnpm build typechecks before it runs vite build', () => {
    const root: unknown = JSON.parse(readFileSync(join(consoleDir, '../../package.json'), 'utf8'));
    const build =
      typeof root === 'object' && root !== null && 'scripts' in root
        ? JSON.stringify(root.scripts)
        : '';
    // tsc -b catches the type errors vite build would skip, so it has to come first.
    expect(build).toMatch(/"build":"tsc -b && pnpm --filter @relay\/console build[^"]*"/);
  });

  it('REQ-048: builds with base /console/, so the api can serve it there', () => {
    expect(consoleConfig.base).toBe('/console/');
  });

  it('REQ-039: the bundle and console config hold no server secret or database URL', () => {
    const files = readdirSync(join(outDir, 'assets')).map((f) =>
      readFileSync(join(outDir, 'assets', f), 'utf8'),
    );
    const config = ['vite.config.ts', 'index.html', 'package.json', 'tsconfig.json'].map((f) =>
      readFileSync(join(consoleDir, f), 'utf8'),
    );
    // The .env.example values, the seed webhook secrets and the shapes of real ones.
    const banned = [
      /postgres(ql)?:\/\//,
      /DATABASE_URL/,
      /AI_API_KEY/,
      /mock-key/,
      /RELAY_DEMO_TOKEN/,
      /whsec_/,
      /sk-[A-Za-z0-9]{16}/,
    ];
    for (const text of [...files, ...config]) {
      for (const pattern of banned) expect(text).not.toMatch(pattern);
    }
  });

  it('REQ-042: dev server proxies the contract routes to the api unchanged', () => {
    const proxy: Record<string, string | ProxyOptions> = consoleConfig.server?.proxy ?? {};
    expect(Object.keys(proxy).sort()).toEqual([
      '/admin/features',
      '/api-keys',
      '/approvals',
      '/audit-events',
      '/auth',
      '/catalog',
      '/data/erasure',
      '/events',
      '/hooks',
      '/ops/flags',
      '/runs',
      '/sandbox',
      '/secrets',
      '/settings/retention',
      '/settings/runtime',
      '/templates',
      '/webhooks',
      '/workflows',
      '/workspace',
    ]);
    for (const route of CONTRACT_ROUTES) {
      const entry = proxy[route];
      expect(typeof entry === 'object' ? entry.target : entry).toBe('http://localhost:8080');
      expect(typeof entry === 'object' ? entry.rewrite : undefined).toBeUndefined();
    }
    expect(consoleConfig.server?.port).toBe(5173);
  });

  it('REQ-432: dev server proxies the Admin boot settings route to the api unchanged', () => {
    const entry = (consoleConfig.server?.proxy ?? {})['/ops/flags'];
    expect(typeof entry === 'object' ? entry.target : entry).toBe('http://localhost:8080');
    expect(typeof entry === 'object' ? entry.rewrite : undefined).toBeUndefined();
  });

  it('REQ-443: dev server proxies the production Features route to the api unchanged', () => {
    const entry = (consoleConfig.server?.proxy ?? {})['/admin/features'];
    expect(typeof entry === 'object' ? entry.target : entry).toBe('http://localhost:8080');
    expect(typeof entry === 'object' ? entry.rewrite : undefined).toBeUndefined();
  });

  it('REQ-434: dev server proxies runtime settings reads and writes to the api unchanged', () => {
    const entry = (consoleConfig.server?.proxy ?? {})['/settings/runtime'];
    expect(typeof entry === 'object' ? entry.target : entry).toBe('http://localhost:8080');
    expect(typeof entry === 'object' ? entry.rewrite : undefined).toBeUndefined();
  });

  it('REQ-441: dev server proxies retention and subject erasure unchanged', () => {
    const proxy = consoleConfig.server?.proxy ?? {};
    expect(proxy['/settings/retention']).toBe('http://localhost:8080');
    expect(proxy['/data/erasure']).toBe('http://localhost:8080');
  });

  it('REQ-083: the built index.html has no inline script, style or event handler', () => {
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc="\/console\/assets\//);
      expect(body?.trim()).toBe('');
    }
    expect(html).not.toMatch(/<style\b/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    // Styles arrive as a same-origin file, which default-src 'self' allows.
    expect(html).toMatch(/<link rel="stylesheet"[^>]+href="\/console\/assets\/[^"]+\.css"/);
    // Every URL the page loads is under /console/, never another origin.
    for (const [, url] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      expect(url).toMatch(/^\/console\//);
    }
  });

  it('REQ-362: the confirm dialog is a lazy chunk the first load never fetches', () => {
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    const loaded = [...html.matchAll(/(?:src|href)="\/console\/assets\/([^"]+)"/g)].map(
      ([, file]) => file ?? '',
    );
    expect(readdirSync(join(outDir, 'assets')).some((f) => /^confirm-dialog-.+\.js$/.test(f))).toBe(
      true,
    );
    expect(loaded.filter((f) => f.startsWith('confirm-dialog-'))).toEqual([]);
  });

  it('REQ-244: the user menu and its positioning code are lazy chunks the first load never fetches', () => {
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    const loaded = [...html.matchAll(/(?:src|href)="\/console\/assets\/([^"]+)"/g)].map(
      ([, file]) => file ?? '',
    );
    const assets = readdirSync(join(outDir, 'assets'));
    expect(assets.some((f) => /^user-menu-.+\.js$/.test(f))).toBe(true);
    expect(loaded.filter((f) => /^(user-menu|usePositioner)-/.test(f))).toEqual([]);
  });

  it('REQ-364: the Help menu is a lazy chunk the first load never fetches', () => {
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    const loaded = [...html.matchAll(/(?:src|href)="\/console\/assets\/([^"]+)"/g)].map(
      ([, file]) => file ?? '',
    );
    const assets = readdirSync(join(outDir, 'assets'));
    expect(assets.some((f) => /^help-menu-.+\.js$/.test(f))).toBe(true);
    expect(loaded.filter((f) => f.startsWith('help-menu-'))).toEqual([]);
  });

  it('REQ-083: the bundle needs no eval and injects no style tag', () => {
    const js = readdirSync(join(outDir, 'assets'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
      .join('\n');
    expect(js).not.toMatch(/\beval\(|new Function\(/);
    // A runtime createElement('style') would need style-src 'unsafe-inline'. Minifiers emit any
    // quote, backticks included. React DOM's own one builds <style precedence> resources, which
    // only a rendered <style> element reaches, and the source check below bans that.
    expect(foreignStyleCreates(js)).toEqual([]);
  });

  it('REQ-249: the graph sets styles only through CSSOM properties, never as an attribute', () => {
    const js = readdirSync(join(outDir, 'assets'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
      .join('\n');
    // React Flow and d3 position cards with el.style.x = ..., which style-src 'self' allows; a
    // style attribute or cssText string is parsed as inline style, which it blocks. These catch
    // the literal forms; a name computed at run time can't be seen here, which is what the
    // browser run under the real CSP is for (D-550).
    expect(js).not.toMatch(/setAttribute(NS)?\((\s*[^,()]+,)?\s*["'`]style["'`]/);
    expect(js).not.toMatch(/\.attr\(\s*["'`]style["'`]/);
    expect(js).not.toMatch(/\.cssText\b/);
    // Markup with a style attribute anywhere in a tag, quoted attributes before it included.
    expect(js).not.toMatch(/<[a-z][a-z0-9-]*\b[^<>]*?\sstyle\s*=/i);
    // The graph really is in the build, so the checks above cover it.
    expect(readdirSync(join(outDir, 'assets')).some((f) => /^builder-.+\.js$/.test(f))).toBe(true);
  });

  it('REQ-249: the style checks catch the forms they claim to', () => {
    const attr = /setAttribute(NS)?\((\s*[^,()]+,)?\s*["'`]style["'`]/;
    const markup = /<[a-z][a-z0-9-]*\b[^<>]*?\sstyle\s*=/i;
    expect('e.setAttribute("style",v)').toMatch(attr);
    expect('e.setAttributeNS(null,`style`,v)').toMatch(attr);
    expect('e.setAttribute("class",v)').not.toMatch(attr);
    expect('x.innerHTML=\'<div class="a" style="color:red">\'').toMatch(markup);
    expect('`<div class="${c}" style="x">`').toMatch(markup);
    expect('`<div class="graph-card">`').not.toMatch(markup);
  });

  it('REQ-083: assets ship as files, never as data: URIs or from another origin', () => {
    // Vite inlines small assets as data: by default; default-src 'self' would block them.
    expect(consoleConfig.build?.assetsInlineLimit).toBe(0);
    const styles = readdirSync(join(outDir, 'assets'))
      .filter((f) => f.endsWith('.css'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'));
    expect(styles.length).toBeGreaterThan(0);
    for (const sheet of styles) {
      for (const [, url] of sheet.matchAll(/url\(\s*["']?([^"')]+)/g)) {
        expect(url).toMatch(/^\/console\//);
      }
      expect(sheet).not.toMatch(/@import/);
    }
    const js = readdirSync(join(outDir, 'assets'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
      .join('\n');
    expect(js).not.toMatch(/["'`]data:(image|font)\//);
  });

  it('REQ-240: Plex Sans and Plex Mono ship as self-hosted woff2 files and nothing else', () => {
    const assets = readdirSync(join(outDir, 'assets'));
    const fonts = assets.filter((f) => /\.(woff2?|ttf|otf|eot)$/.test(f));
    expect(fonts.some((f) => /^ibm-plex-sans-latin-wght-normal-.+\.woff2$/.test(f))).toBe(true);
    for (const weight of [400, 500]) {
      expect(fonts.some((f) => f.startsWith(`ibm-plex-mono-latin-${String(weight)}-normal-`))).toBe(
        true,
      );
    }
    for (const font of fonts) expect(font).toMatch(/\.woff2$/);
    const sheet = assets
      .filter((f) => f.endsWith('.css'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
      .join('\n');
    // Every face the stylesheet declares points at one of those files, under /console/.
    const sources = [...sheet.matchAll(/url\(\s*["']?([^"')]+\.woff2?)/g)].map((m) => m[1] ?? '');
    expect(sources.length).toBeGreaterThanOrEqual(fonts.length);
    for (const src of sources) expect(fonts).toContain(src.replace('/console/assets/', ''));
    expect(sheet).toMatch(/font-family:\s*["']?IBM Plex Sans Variable/);
  });

  it('REQ-302: only the Latin Plex Sans file is preloaded, as a same-origin font', () => {
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    const preloads = [...html.matchAll(/<link\b[^>]*rel="preload"[^>]*>/g)].map((m) => m[0]);
    expect(preloads).toHaveLength(1);
    const [link = ''] = preloads;
    expect(link).toMatch(/href="\/console\/assets\/ibm-plex-sans-latin-wght-normal-[^"]+\.woff2"/);
    expect(link).toMatch(/\sas="font"/);
    expect(link).toMatch(/\stype="font\/woff2"/);
    // Fonts load in CORS mode; without crossorigin the browser fetches the file twice.
    expect(link).toMatch(/\scrossorigin(\s|>|=)/);
    const file = /href="\/console\/assets\/([^"]+)"/.exec(link)?.[1] ?? '';
    expect(existsSync(join(outDir, 'assets', file))).toBe(true);
  });

  it('REQ-302, REQ-303: the built stylesheet flattens the Simple-view rules and keeps the tokens', () => {
    const sheet = readdirSync(join(outDir, 'assets'))
      .filter((f) => f.endsWith('.css'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
      .join('\n');
    // Browsers that lack CSS nesting need the flat selector, so the build must flatten it.
    expect(sheet).toMatch(/:where\(:root\[data-view=["']?simple["']?\]\)\s*\.label-caps\s*\{/);
    expect(sheet).toMatch(/:where\(:root\[data-view=["']?simple["']?\]\)\s*\.dot-grid\s*\{/);
    expect(sheet).toMatch(/--elevation-popover:/);
    expect(sheet).toMatch(/--scrim:/);
  });

  it('REQ-240: Tailwind compiles at build time; the bundle carries no Tailwind runtime', () => {
    const sheet = readdirSync(join(outDir, 'assets'))
      .filter((f) => f.endsWith('.css'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
      .join('\n');
    // Utilities the Button variants use made it into the static stylesheet.
    for (const cls of ['bg-primary', 'text-on-primary', 'bg-danger-solid', 'rounded-control'])
      expect(sheet).toContain(`.${cls}`);
    // mt-7 appears only in button.test.tsx; Tailwind scans src/ alone, so it must not ship.
    expect(sheet).not.toMatch(/\.mt-7\b/);
    const js = readdirSync(join(outDir, 'assets'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
      .join('\n');
    expect(js).not.toMatch(/tailwindcss|@tailwind/);
  });

  it('REQ-329: the cron library sits in the builder chunk, never in the first load', () => {
    const assets = join(outDir, 'assets');
    const builder = readdirSync(assets).filter((f) => /^builder-[A-Za-z0-9_-]{8}\.js$/.test(f));
    expect(builder).toHaveLength(1);
    // croner's own error text, which the trigger setup shows for a bad cron.
    const marker = 'CronPattern';
    expect(readFileSync(join(assets, builder[0] ?? ''), 'utf8')).toContain(marker);
    const others = readdirSync(assets).filter((f) => f.endsWith('.js') && f !== builder[0]);
    for (const f of others) expect(readFileSync(join(assets, f), 'utf8'), f).not.toContain(marker);
  });

  it('REQ-088, REQ-244: the console build keeps its bundle budget', () => {
    const { failures, initialBytes } = checkBundle(outDir);
    expect(failures).toEqual([]);
    // The production build: React's development one carries jsxDEV calls and is far larger.
    const js = readdirSync(join(outDir, 'assets')).filter((f) => f.endsWith('.js'));
    for (const f of js)
      expect(readFileSync(join(outDir, 'assets', f), 'utf8')).not.toMatch(/jsxDEV/);
    expect(initialBytes).toBeGreaterThan(0);
  });

  /**
   * Builds a small app with the console's chunk groups; `how` is how main loads builder code.
   * `shared`: builder code and main both import src/shared.ts, as builder pages will React.
   */
  async function buildFixture(how: 'lazy' | 'static' | 'shared'): Promise<string> {
    const root = mkdtempSync(join(tmpdir(), 'relay-split-'));
    fixtures.push(root);
    mkdirSync(join(root, 'src', 'builder'), { recursive: true });
    writeFileSync(
      join(root, 'index.html'),
      '<!doctype html><html><body><script type="module" src="/src/main.ts"></script></body></html>',
    );
    writeFileSync(
      join(root, 'src', 'shared.ts'),
      'export const shared = (s: string) => `shared-marker:${s}`;\n',
    );
    writeFileSync(
      join(root, 'src', 'builder', 'canvas.ts'),
      how === 'shared'
        ? 'import { shared } from "../shared.ts"; export const canvas = () => shared("canvas");\n'
        : 'export const canvas = () => "canvas";\n',
    );
    const lazy = 'void import("./builder/canvas.ts").then((m) => m.canvas());';
    writeFileSync(
      join(root, 'src', 'main.ts'),
      how === 'lazy'
        ? `document.title = "x"; ${lazy}\n`
        : how === 'shared'
          ? `import { shared } from "./shared.ts"; document.title = shared("main"); ${lazy}\n`
          : 'import { canvas } from "./builder/canvas.ts"; document.title = canvas();\n',
    );
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      base: '/console/',
      build: {
        outDir: join(root, 'dist'),
        rolldownOptions: consoleConfig.build?.rolldownOptions ?? {},
      },
    });
    return join(root, 'dist');
  }

  it('REQ-244: builder code imported lazily lands in its own chunk, out of the first load', async () => {
    const dist = await buildFixture('lazy');
    expect(readdirSync(join(dist, 'assets')).some((f) => /^builder-.+\.js$/.test(f))).toBe(true);
    expect(checkBundle(dist).failures).toEqual([]);
  }, 60_000);

  it('REQ-244: a module both the first load and builder code import stays out of the builder chunk', async () => {
    const dist = await buildFixture('shared');
    const builder = readdirSync(join(dist, 'assets')).filter((f) => /^builder-.+\.js$/.test(f));
    expect(builder).toHaveLength(1);
    expect(checkBundle(dist).failures).toEqual([]);
    const chunk = readFileSync(join(dist, 'assets', builder[0] ?? ''), 'utf8');
    expect(chunk).not.toContain('shared-marker');
  }, 60_000);

  it('REQ-244: builder code imported up front fails the budget check', async () => {
    const dist = await buildFixture('static');
    expect(checkBundle(dist).failures).toEqual([
      expect.stringMatching(
        /^assets\/builder-.+\.js is in the first load, but the builder group is lazy$/,
      ),
    ]);
  }, 60_000);

  it('REQ-083: no console source uses inline style props or raw HTML', () => {
    const sources = readdirSync(join(consoleDir, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => readFileSync(join(consoleDir, 'src', f), 'utf8'));
    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources) {
      expect(source).not.toMatch(/\bstyle=\{/);
      // A rendered <style> is what would reach React DOM's createElement('style') (REQ-203a).
      expect(source).not.toMatch(/<style[\s>]/);
      expect(source).not.toMatch(
        /dangerouslySetInnerHTML|(inner|outer)HTML\s*=|insertAdjacentHTML|srcDoc|document\.write/,
      );
    }
  });
});
