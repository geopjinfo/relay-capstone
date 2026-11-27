import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

interface Service {
  readonly image?: string;
  readonly ports: readonly { readonly host_ip?: unknown; readonly published?: unknown }[];
  readonly logging: Readonly<Record<string, unknown>>;
  readonly healthcheck: readonly unknown[];
  readonly profiles: readonly unknown[];
  readonly raw: Readonly<Record<string, unknown>>;
}
interface Config {
  readonly services: Readonly<Record<string, Service>>;
}

const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? Array.from<unknown>(v) : []);

function toService(v: unknown): Service {
  const s = record(v);
  return {
    ...(typeof s.image === 'string' ? { image: s.image } : {}),
    ports: list(s.ports).map(record),
    logging: record(s.logging),
    healthcheck: list(record(s.healthcheck).test),
    profiles: list(s.profiles),
    raw: s,
  };
}

/** The file as compose itself resolves it, every profile included. */
function composeConfig(): Config {
  const out = execFileSync(
    'docker',
    ['compose', '--profile', 'addons', 'config', '--format', 'json'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, RELAY_DEMO_TOKEN: 'x'.repeat(43) },
    },
  );
  const services = record(record(JSON.parse(out)).services);
  return {
    services: Object.fromEntries(Object.entries(services).map(([k, v]) => [k, toService(v)])),
  };
}

const PINNED = /^[a-z0-9./-]+:[0-9][\w.-]*@sha256:[0-9a-f]{64}$/;

describe('compose baseline', () => {
  const config = composeConfig();
  const services = Object.entries(config.services);

  it('REQ-091: every published port binds to 127.0.0.1 only', () => {
    const published = services.flatMap(([name, s]) =>
      s.ports.map((p) => ({ name, published: p.published, hostIp: p.host_ip })),
    );
    expect(published.length).toBeGreaterThan(0);
    for (const p of published) expect(p, p.name).toMatchObject({ hostIp: '127.0.0.1' });
  });

  it('REQ-091: every pulled image is pinned to an exact version tag and a digest', () => {
    for (const [name, s] of services) {
      if (s.image === undefined) continue;
      if (s.image.startsWith('relay-')) continue;
      expect(s.image, name).toMatch(PINNED);
    }
  });

  it('REQ-091: Jaeger is the v2 image, only under the addons profile', () => {
    expect(config.services.jaeger?.image).toMatch(/^jaegertracing\/jaeger:2\./);
    expect(config.services.jaeger?.profiles).toEqual(['addons']);
  });

  it('REQ-091: every service rotates json-file logs with max-size and max-file', () => {
    for (const [name, s] of services) {
      expect(s.logging.driver, name).toBe('json-file');
      const options = record(s.logging.options);
      expect(options['max-size'], name).toMatch(/^\d+[km]$/);
      expect(options['max-file'], name).toMatch(/^\d+$/);
    }
  });

  it('REQ-091: the mocks have healthchecks against their own port and /health', () => {
    for (const name of ['mock-world', 'mock-llm']) {
      const service = config.services[name];
      const command = list(service?.raw.command).map(String);
      const port = command[command.indexOf('--port') + 1];
      expect(port, name).toMatch(/^\d+$/);
      expect(service?.healthcheck.join(' '), name).toContain(
        `http://127.0.0.1:${String(port)}/health`,
      );
    }
  });
});
