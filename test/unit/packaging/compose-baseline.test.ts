import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WORKER_ENV_SCHEMA } from '../../../apps/worker/src/config.js';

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
    [
      'compose',
      '--profile',
      'addons',
      '--profile',
      'observability',
      '--profile',
      'email',
      '--profile',
      'scale',
      'config',
      '--format',
      'json',
    ],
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

// Prometheus and Alloy tag their releases with a leading v (v3.16.0).
const PINNED = /^[a-z0-9./-]+:v?[0-9][\w.-]*@sha256:[0-9a-f]{64}$/;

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

  it('REQ-270: the orchestrator pieces exist: api readiness on /ready, a worker liveness port a probe can reach, a migrate job first', () => {
    const api = config.services['api'];
    const worker = config.services['worker'];
    expect(api?.healthcheck.join(' ')).toContain('/ready');
    // The worker serves no traffic: liveness only, on a metrics listener off loopback.
    expect(worker?.healthcheck.join(' ') ?? '').not.toContain('/ready');
    expect(record(worker?.raw['environment'])['METRICS_HOST']).toBe('0.0.0.0');
    for (const name of ['api', 'worker']) {
      expect(record(record(config.services[name]?.raw.depends_on)['migrate']), name).toMatchObject({
        condition: 'service_completed_successfully',
      });
      expect(config.services[name]?.raw['init'], name).toBe(true);
    }
    expect(config.services['migrate']?.raw['restart'] ?? 'no').toBe('no');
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

  const env = (name: string): Record<string, unknown> =>
    record(config.services[name]?.raw.environment);
  const dependsOn = (name: string): Record<string, unknown> =>
    record(config.services[name]?.raw.depends_on);

  it('REQ-067: api and worker start only after migrate exits 0, and migrate after Postgres is healthy', () => {
    for (const name of ['api', 'worker']) {
      expect(record(dependsOn(name).migrate).condition, name).toBe(
        'service_completed_successfully',
      );
      expect(record(dependsOn(name).postgres).condition, name).toBe('service_healthy');
    }
    expect(record(dependsOn('migrate').postgres).condition).toBe('service_healthy');
    expect(config.services.migrate?.raw.command).toEqual(['node', 'dist/migrate.js']);
    expect(config.services.migrate?.raw.restart).toBe('no');
  });

  it('REQ-091: api, worker and migrate run read-only, with no capabilities, under init', () => {
    for (const name of ['api', 'worker', 'migrate']) {
      const raw = config.services[name]?.raw ?? {};
      expect(raw.read_only, name).toBe(true);
      expect(raw.cap_drop, name).toEqual(['ALL']);
      expect(raw.init, name).toBe(true);
    }
  });

  it('REQ-091: each container gets only its own config, and metrics ports stay unpublished', () => {
    // The profile and RELAY_SEED_DEMO decide only whether the demo seeds load (REQ-276).
    expect(Object.keys(env('migrate')).sort()).toEqual([
      'DATABASE_URL',
      'RELAY_PROFILE',
      'RELAY_SEED_DEMO',
    ]);
    expect(env('worker')).not.toHaveProperty('RELAY_DEMO_TOKEN');
    expect(env('api')).not.toHaveProperty('MOCK_WORLD_URL');
    const published = services.flatMap(([, s]) => s.ports.map((p) => String(p.published)));
    expect(published).not.toContain('9464');
    expect(published).not.toContain('9465');
    expect(published).toContain('8080');
  });

  it("D-016: the worker pipes the seeds' localhost:9210 to the mock world", () => {
    expect(env('worker')).toMatchObject({
      WORKER_LOOPBACK_TARGET: 'mock-world:9210',
      MOCK_WORLD_URL: 'http://mock-world:9210',
      AI_PROVIDER: 'mock',
    });
    for (const mock of ['mock-world', 'mock-llm'])
      expect(record(dependsOn('worker')[mock]).condition, mock).toBe('service_healthy');
  });

  it('REQ-066: the worker gets longer than its drain to stop', () => {
    const grace = /^(\d+)s$/.exec(String(config.services.worker?.raw.stop_grace_period));
    const drainMs = Number(
      env('worker').WORKER_DRAIN_MS ?? WORKER_ENV_SCHEMA.shape.WORKER_DRAIN_MS.parse(undefined),
    );
    expect(Number(grace?.[1]) * 1000).toBeGreaterThan(drainMs);
  });

  it('REQ-273: the observability stack runs only under its own profile, without privileges, and keeps 35 days of metrics', () => {
    const stack = ['prometheus', 'alertmanager', 'loki', 'alloy', 'grafana'];
    for (const name of stack) {
      const raw = config.services[name]?.raw ?? {};
      expect(config.services[name]?.profiles).toEqual(['observability']);
      expect(raw['cap_drop']).toEqual(['ALL']);
      expect(raw['security_opt']).toEqual(['no-new-privileges:true']);
      // Alloy runs as root for the socket; DAC_OVERRIDE opens its alloy-owned data directory.
      expect(raw['cap_add'] ?? []).toEqual(name === 'alloy' ? ['DAC_OVERRIDE'] : []);
    }
    const command = list(config.services['prometheus']?.raw['command']);
    expect(command).toContain('--storage.tsdb.retention.time=35d');
    // A cold start isn't counted as the api being down.
    expect(record(record(config.services['prometheus']?.raw['depends_on'])['api'])).toMatchObject({
      condition: 'service_healthy',
    });
    // Grafana's default admin/admin never serves: an empty password stops it starting.
    expect(list(config.services['grafana']?.raw['entrypoint']).join(' ')).toMatch(
      /\[ -n "\$\$GF_SECURITY_ADMIN_PASSWORD" \] \|\| \{.*exit 1; \}; exec \/run\.sh/,
    );
    expect(list(config.services['alloy']?.raw['command'])).toContain('--disable-reporting');
    // Alertmanager is one instance: its gossip listener is off, so no cluster port opens.
    expect(list(config.services['alertmanager']?.raw['command'])).toContain(
      '--cluster.listen-address=',
    );
    // Nothing in the default set changes: every other service is as it was, or another profile's.
    const defaults = services.filter(([, s]) => s.profiles.length === 0).map(([n]) => n);
    expect(defaults.filter((n) => stack.includes(n))).toEqual([]);
  });

  it('REQ-587: Valkey runs only under the scale profile, pinned, unpublished, read-only and without persistence', () => {
    const valkey = config.services['valkey'];
    expect(valkey?.profiles).toEqual(['scale']);
    expect(valkey?.image).toMatch(/^valkey\/valkey:[\d.]+-alpine@sha256:[0-9a-f]{64}$/);
    expect(valkey?.ports).toEqual([]);
    expect(valkey?.raw.read_only).toBe(true);
    expect(valkey?.raw.cap_drop).toEqual(['ALL']);
    expect(list(valkey?.raw.command)).toEqual(
      expect.arrayContaining(['--save', '', '--appendonly', 'no']),
    );
    const command = list(valkey?.raw.command).join(' ');
    expect(command).toMatch(/--maxmemory \d+mb/);
    expect(command).toContain('--maxmemory-policy volatile-ttl');
    expect(valkey?.raw.tmpfs).toEqual(['/data']);
    expect(env('api')).toMatchObject({
      RELAY_ADAPTERS: 'postgres',
      RELAY_REDIS_URL: 'redis://valkey:6379',
    });
    expect(record(config.services['api']?.raw.depends_on)).not.toHaveProperty('valkey');
  });

  it('REQ-627: Mailpit runs only under the email profile, pinned, on loopback ports', () => {
    const mailpit = config.services['mailpit'];
    expect(mailpit?.profiles).toEqual(['email']);
    expect(mailpit?.image).toMatch(/^axllent\/mailpit:v[\d.]+@sha256:[0-9a-f]{64}$/);
    expect(mailpit?.ports.map((p) => [p.host_ip, p.published])).toEqual([
      ['127.0.0.1', '8025'],
      ['127.0.0.1', '1025'],
    ]);
  });
});
