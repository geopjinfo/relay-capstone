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

  it('REQ-091: is multi-stage on the .node-version base pinned by exact version and digest', () => {
    // REQ-277: the image runs the Node the checks run on, so a bump moves both or neither.
    const version = read('.node-version').trim();
    expect(froms.length).toBeGreaterThanOrEqual(2);
    const pinned = `^ARG NODE_IMAGE=node:${version.replaceAll('.', '\\.')}-slim@sha256:[0-9a-f]{64}$`;
    expect(lines).toContainEqual(expect.stringMatching(new RegExp(pinned)));
    for (const from of froms) expect(from).toMatch(/^FROM \$\{NODE_IMAGE\}( AS \w+)?$/);
  });

  it('REQ-091: ships production dependencies only, from a frozen lockfile', () => {
    expect(lines.join('\n')).toMatch(/pnpm install --frozen-lockfile/);
    expect(lines.join('\n')).toMatch(new RegExp(`--filter @relay/${app} deploy --prod`));
    // The runtime stage copies only the deployed app, the pack data, the console bundle, the
    // checked-in templates (REQ-341) and the licence files (REQ-485).
    for (const copy of runtime.filter((l) => l.startsWith('COPY ')))
      expect(copy).toMatch(
        /--from=build \/(out|src\/pack\/data|src\/apps\/console\/dist|src\/templates |src\/LICENSE \/src\/NOTICE)/,
      );
  });

  it('REQ-485: the image carries LICENSE, NOTICE and THIRD_PARTY_NOTICES.md', () => {
    expect(runtime).toContain(
      'COPY --from=build /src/LICENSE /src/NOTICE /src/THIRD_PARTY_NOTICES.md /relay/',
    );
  });

  it('REQ-091: runs as node with NODE_ENV=production and starts node dist/main.js in exec form', () => {
    expect(runtime).toContain('USER node');
    expect(runtime).toContain('ENV NODE_ENV=production');
    expect(runtime.filter((l) => l.startsWith('CMD ')).at(-1)).toBe('CMD ["node", "dist/main.js"]');
    expect(runtime.some((l) => l.startsWith('ENTRYPOINT '))).toBe(false);
  });

  it('REQ-271: the runtime stage upgrades only libc6 and libc-bin over the pinned base, and drops the apt lists', () => {
    // CVE-2026-136270 (D-1965); the scan in ci:local proves the built image is clear of it.
    const apt = runtime.filter((l) => l.includes('apt-get'));
    expect(apt).toHaveLength(1);
    const step = apt[0] ?? '';
    expect(step).toMatch(
      /apt-get \$opts install -y --no-install-recommends --only-upgrade libc6 libc-bin;/,
    );
    expect(step.match(/apt-get \$opts install/g)).toHaveLength(1);
    expect(step).toMatch(/rm -rf \/var\/lib\/apt\/lists\/\*$/);
    expect(step).toContain('mode=0444');
  });
});

describe.each([
  ['api', 'apps/api/src/main.ts'],
  ['worker', 'apps/worker/src/compose.ts'],
])('%s catalog wiring', (app, source) => {
  it('REQ-207: reads the pack catalog from pack/data, which the image still copies, and the extension only behind its flag', () => {
    const text = read(source);
    expect(text).toContain("new URL('../../../pack/data/node_catalog.json', import.meta.url)");
    expect(text).toContain("extension: flagOn(config.flags, 'RELAY_EXT_CATALOG')");
    expect(text).not.toMatch(/\bloadCatalog\(/);
    expect(instructions(read(`apps/${app}/Dockerfile`))).toContain(
      'COPY --from=build /src/pack/data /relay/pack/data',
    );
  });
});

describe('showcase templates in the images', () => {
  it('REQ-509: the worker (migrate seeds them) and chaos (the scripted model answers them) copy templates/', () => {
    for (const app of ['worker', 'chaos'])
      expect(instructions(read(`apps/${app}/Dockerfile`)), app).toContain(
        'COPY --from=build /src/templates /relay/templates',
      );
    expect(instructions(read('.dockerignore'))).not.toContain('templates');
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
    const runtime = lines.slice(lines.findLastIndex((l) => l.startsWith('FROM ')));
    const check = runtime.find((l) => l.startsWith('HEALTHCHECK '));
    expect(check).toBeDefined();
    expect(check).toMatch(/CMD \["node", "-e", ".*\/health/);
    expect(check).toMatch(/WORKER_METRICS_PORT \|\| '9464'/);
  });
});
