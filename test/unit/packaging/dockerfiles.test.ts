import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

/** Instructions with continuation lines joined and comments dropped. */
function instructions(text: string): string[] {
  return text
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

describe.each(['api', 'worker'])('apps/%s/Dockerfile', (app) => {
  const lines = instructions(read(`apps/${app}/Dockerfile`));
  const froms = lines.filter((l) => l.startsWith('FROM '));
  const runtime = lines.slice(lines.lastIndexOf(froms.at(-1) ?? ''));

  it('REQ-091: is multi-stage on a Node 22 base pinned by exact version and digest', () => {
    expect(froms.length).toBeGreaterThanOrEqual(2);
    expect(lines).toContainEqual(
      expect.stringMatching(/^ARG NODE_IMAGE=node:22\.\d+\.\d+-slim@sha256:[0-9a-f]{64}$/),
    );
    for (const from of froms) expect(from).toMatch(/^FROM \$\{NODE_IMAGE\}( AS \w+)?$/);
  });

  it('REQ-091: ships production dependencies only, from a frozen lockfile', () => {
    expect(lines.join('\n')).toMatch(/pnpm install --frozen-lockfile/);
    expect(lines.join('\n')).toMatch(new RegExp(`--filter @relay/${app} deploy --prod`));
    // The runtime stage copies only the deployed app (and the pack data the worker reads).
    for (const copy of runtime.filter((l) => l.startsWith('COPY ')))
      expect(copy).toMatch(/--from=build \/(out|src\/pack\/data|src\/apps\/console\/dist)/);
  });

  it('REQ-091: runs as node with NODE_ENV=production and starts node dist/main.js in exec form', () => {
    expect(runtime).toContain('USER node');
    expect(runtime).toContain('ENV NODE_ENV=production');
    expect(runtime.filter((l) => l.startsWith('CMD ')).at(-1)).toBe('CMD ["node", "dist/main.js"]');
    expect(runtime.some((l) => l.startsWith('ENTRYPOINT '))).toBe(false);
  });
});

describe('.dockerignore', () => {
  const ignored = instructions(read('.dockerignore'));

  it('REQ-091: keeps .env, installed modules, build output and tests out of the context', () => {
    for (const entry of [
      '**/.env',
      '**/.env.*',
      '**/node_modules',
      '**/dist',
      '.git',
      'test',
      '**/test',
    ])
      expect(ignored).toContain(entry);
  });
});

describe('apps/api/Dockerfile console bundle', () => {
  it('REQ-042: builds the console and ships its dist beside the api', () => {
    const lines = instructions(read('apps/api/Dockerfile'));
    expect(lines).toContain('RUN pnpm --filter @relay/console build');
    expect(lines).toContain('COPY --from=build /src/apps/console/dist /relay/apps/console/dist');
  });
});

describe('apps/worker/Dockerfile healthcheck', () => {
  it('REQ-046: the runtime stage probes /health on the metrics listener', () => {
    const lines = instructions(read('apps/worker/Dockerfile'));
    const runtime = lines.slice(
      lines.lastIndexOf(lines.filter((l) => l.startsWith('FROM ')).at(-1) ?? ''),
    );
    const check = runtime.find((l) => l.startsWith('HEALTHCHECK '));
    expect(check).toBeDefined();
    expect(check).toMatch(/CMD \["node", "-e", ".*\/health/);
    expect(check).toMatch(/WORKER_METRICS_PORT/);
  });
});
