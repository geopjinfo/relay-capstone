import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');

const instructions = (text: string): string[] =>
  text
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));

describe('apps/prism-lite/Dockerfile', () => {
  const lines = instructions(read('apps/prism-lite/Dockerfile'));
  const froms = lines.filter((l) => l.startsWith('FROM '));
  const runtime = lines.slice(lines.lastIndexOf(froms.at(-1) ?? ''));

  it('REQ-127: matches the api and worker images: pinned base, prod deps, node user', () => {
    const api = instructions(read('apps/api/Dockerfile')).find((l) =>
      l.startsWith('ARG NODE_IMAGE='),
    );
    expect(lines).toContain(api);
    expect(lines.join('\n')).toMatch(
      /pnpm install --frozen-lockfile --filter @relay\/prism-lite\.\.\./,
    );
    expect(lines.join('\n')).toMatch(/--filter @relay\/prism-lite deploy --prod/);
    for (const copy of runtime.filter((l) => l.startsWith('COPY ')))
      expect(copy).toMatch(/^COPY --from=(build \/out\/apps\/prism-lite |model \/models )/);
    expect(runtime).toContain('USER node');
    expect(runtime).toContain('ENV NODE_ENV=production');
    expect(runtime.at(-1)).toBe('CMD ["node", "dist/main.js"]');
  });

  it('REQ-525: carries the embedding model only when built with one, fetched by its hash', () => {
    const text = lines.join('\n');
    expect(lines).toContain('ARG PRISM_MODEL=no-model');
    expect(lines).toContain('FROM ${PRISM_MODEL} AS model');
    expect(text).toMatch(
      /ARG MINILM_MODEL_SHA256=6fd5d72fe4589f189f8ebc006442dbb529bb7ce38f8082112682524616046452/,
    );
    expect(text).toMatch(
      /ARG MINILM_VOCAB_SHA256=07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3\n/,
    );
    const adds = lines.filter((l) => l.startsWith('ADD '));
    expect(adds).toEqual([
      'ADD --checksum=sha256:${MINILM_MODEL_SHA256} ${MINILM_RELEASE}/model.onnx /models/minilm-1/model.onnx',
      'ADD --checksum=sha256:${MINILM_VOCAB_SHA256} ${MINILM_RELEASE}/vocab.txt /models/minilm-1/vocab.txt',
    ]);
    expect(text).toMatch(
      /ARG MINILM_RELEASE=https:\/\/github\.com\/geopjinfo\/relay-capstone\/releases\/download\/models-minilm-1\n/,
    );
    expect(runtime).toContain('COPY --from=model /models /relay/models');
    expect(runtime).toContain('ENV ORT_DISABLE_TELEMETRY=1');
    // The runtime's macOS and Windows binaries never reach the Linux image.
    const prune = lines.find((l) => l.startsWith('RUN find /out/apps/prism-lite/node_modules '));
    expect(prune).toContain("-path '*/onnxruntime-node/bin/napi-v6/*'");
    expect(prune).toMatch(/\\\( -name darwin -o -name win32 \\\) -prune -exec rm -rf \{\} \+$/);
  });

  it('REQ-127: ships its migrations with the build', () => {
    const pkg: unknown = JSON.parse(read('apps/prism-lite/package.json'));
    // REQ-521: the bundled pack ships too, for the showcase's prism-migrate; REQ-531: the ops console.
    expect(pkg).toHaveProperty('files', [
      'dist',
      'migrations',
      'data',
      'console',
      '!dist/**/*.tsbuildinfo',
    ]);
  });
});

describe('compose', () => {
  const compose = read('compose.yaml');
  const block = (name: string): string => {
    const start = compose.indexOf(`\n  ${name}:\n`);
    const next = compose.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/);
    return compose.slice(start, next === -1 ? undefined : start + 1 + next);
  };

  it.each(['prism-lite', 'prism-migrate', 'mock-llm-beta'])(
    'REQ-127: %s runs only under --profile addons',
    (service) => {
      expect(block(service)).toMatch(/profiles: \["addons"\]/);
    },
  );

  it('REQ-597: passes the gateway URL from Compose and keeps the migration owner separate', () => {
    expect(block('prism-lite')).toContain('PRISM_DATABASE_URL: ${PRISM_DATABASE_URL:-}');
    expect(block('prism-migrate')).toContain(
      'PRISM_DATABASE_URL: ${PRISM_MIGRATION_DATABASE_URL:-postgres://relay:relay@postgres:5432/relay}',
    );
  });

  it('REQ-410: the core stack never starts the gateway or waits on it', () => {
    const start = compose.indexOf('\nservices:\n');
    const end = compose.slice(start + 1).search(/\n[a-z]/);
    const section = compose.slice(start, end === -1 ? undefined : start + 1 + end);
    const services = [...section.matchAll(/\n {2}([a-z][\w-]*):\n/g)].map((m) => m[1] ?? '');
    const core = services.filter((name) => !/profiles: \[/.test(block(name)));
    expect(core).toEqual(
      expect.arrayContaining(['postgres', 'mock-world', 'mock-llm', 'migrate', 'api', 'worker']),
    );
    const profiled = services.filter((name) => !core.includes(name));
    for (const name of core) {
      expect(block(name), name).not.toMatch(/prism/);
      // A core service that waits on a profiled one would pull it into the graded stack.
      for (const other of profiled)
        expect(block(name), `${name} -> ${other}`).not.toMatch(
          new RegExp(`\\n\\s+(${other}:\\s*\\{|- ${other}\\n)`),
        );
    }
  });

  it('REQ-127: the core worker still talks to the mock, not Prism-lite', () => {
    expect(block('worker')).toMatch(/AI_BASE_URL: http:\/\/mock-llm:9001\/v1/);
    expect(block('worker')).not.toMatch(/prism/);
  });
});

it('REQ-596: builds the rate index after committing the reservation constraint change', () => {
  const migrations = 'apps/prism-lite/migrations';
  expect(read(`${migrations}/0003_retention.sql`)).not.toMatch(/ON prism\.rate\b/);
  expect(read(`${migrations}/0006_rate_retention.sql`)).toMatch(
    /CREATE INDEX IF NOT EXISTS rate_retention ON prism\.rate/,
  );
  expect(read('apps/prism-lite/src/migrate.ts')).toMatch(/singleTransaction:\s*false/);
});

it('REQ-596: separates the reservation constraint replacement from validation and index builds', () => {
  const migrations = 'apps/prism-lite/migrations';
  const replace = read(`${migrations}/0003_retention.sql`);
  expect(replace).toMatch(/ADD CONSTRAINT reservations_status_check[^;]*NOT VALID;/);
  expect(replace).not.toMatch(/CREATE INDEX|VALIDATE CONSTRAINT/);
  const validate = read(`${migrations}/0007_validate_retention.sql`);
  expect(validate).toMatch(/VALIDATE CONSTRAINT reservations_status_check;/);
  expect(validate).toMatch(/CREATE INDEX IF NOT EXISTS reservations_retention/);
  expect(validate).toMatch(/CREATE INDEX IF NOT EXISTS requests_retention/);
});
