import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');

const instructions = (text: string): string[] =>
  text
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));

describe('apps/trustdesk/Dockerfile', () => {
  const lines = instructions(read('apps/trustdesk/Dockerfile'));
  const froms = lines.filter((l) => l.startsWith('FROM '));
  const runtime = lines.slice(lines.lastIndexOf(froms.at(-1) ?? ''));

  it('REQ-540: matches the api image: pinned base, prod deps only, node user', () => {
    const api = instructions(read('apps/api/Dockerfile')).find((l) =>
      l.startsWith('ARG NODE_IMAGE='),
    );
    expect(lines).toContain(api);
    expect(lines.join('\n')).toMatch(
      /pnpm install --frozen-lockfile --filter @relay\/trustdesk\.\.\./,
    );
    expect(lines.join('\n')).toMatch(/--filter @relay\/trustdesk deploy --prod/);
    for (const copy of runtime.filter((l) => l.startsWith('COPY ')))
      expect(copy).toMatch(
        /^COPY --from=build \/(out\/apps\/trustdesk |src\/LICENSE \/src\/NOTICE )/,
      );
    // REQ-485: the image carries the licence files.
    expect(runtime).toContain(
      'COPY --from=build /src/LICENSE /src/NOTICE /src/THIRD_PARTY_NOTICES.md /relay/',
    );
    expect(runtime).toContain('USER node');
    expect(runtime).toContain('ENV NODE_ENV=production');
    expect(runtime.at(-1)).toBe('CMD ["node", "dist/main.js"]');
  });

  it('REQ-540: ships its dataset and migrations with the build', () => {
    const pkg: unknown = JSON.parse(read('apps/trustdesk/package.json'));
    expect(pkg).toHaveProperty('files', ['dist', 'data', 'migrations', '!dist/**/*.tsbuildinfo']);
  });
});

describe('graded stack without TrustDesk', () => {
  const compose = read('compose.yaml');
  const services = compose.slice(compose.indexOf('\nservices:\n'), compose.indexOf('\nvolumes:\n'));
  const blocks = services
    .split(/\n(?= {2}[a-z][\w-]*:\n)/)
    .slice(1)
    .map((b) => ({ name: b.trim().split(':')[0] ?? '', text: b }));

  it.each(['trustdesk', 'trustdesk-migrate'])(
    'REQ-540: %s runs only under --profile addons',
    (n) => {
      expect(blocks.find((b) => b.name === n)?.text).toMatch(/profiles: \["addons"\]/);
    },
  );

  it('REQ-540: no service the core `docker compose up` starts mentions TrustDesk', () => {
    const core = blocks.filter((b) => !/profiles:/.test(b.text));
    expect(core.map((b) => b.name).sort()).toEqual([
      'api',
      'migrate',
      'mock-llm',
      'mock-world',
      'postgres',
      'worker',
    ]);
    for (const b of core) expect(b.text).not.toMatch(/trustdesk/i);
  });

  it('REQ-540: the graded images and every other workspace leave it out', () => {
    for (const app of ['api', 'worker'])
      expect(read(`apps/${app}/Dockerfile`)).not.toMatch(/trustdesk/i);
    for (const group of ['apps', 'packages'])
      for (const name of readdirSync(new URL(`../../../../${group}`, import.meta.url))) {
        if (name === 'trustdesk') continue;
        const path = `${group}/${name}/package.json`;
        if (!existsSync(new URL(`../../../../${path}`, import.meta.url))) continue;
        expect(read(path), path).not.toMatch(/@relay\/trustdesk/);
      }
  });

  it('REQ-540: pnpm test:graded leaves its tests out', () => {
    const addons = /export const ADDON_TESTS = \[([^\]]*)\]/.exec(read('vitest.config.ts'))?.[1];
    expect(addons).toContain("'apps/trustdesk/**'");
  });
});
