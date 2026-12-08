import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// REQ-588: the stack `pnpm bench:scale` brings up, as compose resolves it.

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};

function benchServices(): Record<string, Record<string, unknown>> {
  const out = execFileSync(
    'docker',
    [
      'compose',
      '-f',
      'compose.yaml',
      '-f',
      'compose.bench.yaml',
      '--profile',
      'scale',
      'config',
      '--format',
      'json',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, RELAY_DEMO_TOKEN: 'x'.repeat(43), RELAY_ADAPTERS: 'redis' },
    },
  );
  const all = record(record(JSON.parse(out)).services);
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, record(v)]));
}

describe('REQ-588: compose.bench.yaml', () => {
  const services = benchServices();
  const env = (name: string) => record(services[name]?.environment);

  it('REQ-588: runs two apis and the workers under the production profile with the demo workflows', () => {
    for (const api of ['api', 'api-2'])
      expect(env(api), api).toMatchObject({
        RELAY_PROFILE: 'production',
        RELAY_ADAPTERS: 'redis',
        RELAY_EVENTS_MAX_STREAMS: '5000',
      });
    expect(env('worker')).toMatchObject({ RELAY_PROFILE: 'production' });
    expect(env('migrate')).toMatchObject({ RELAY_PROFILE: 'production', RELAY_SEED_DEMO: 'true' });
    const published = (name: string): unknown[] => {
      const ports: unknown = services[name]?.ports;
      return Array.isArray(ports) ? ports.map((p: unknown) => record(p).published) : [];
    };
    expect(published('api')).toEqual(['8080']);
    expect(published('api-2')).toEqual(['8081']);
  });

  it('REQ-588: raises the quotas so the benchmark measures the stack, not the limits', () => {
    for (const api of ['api', 'api-2'])
      expect(env(api), api).toMatchObject({
        RELAY_RATE_API_KEY: '1000000',
        RELAY_RATE_HOOK_IP: '1000000',
        RELAY_RATE_HOOK_WORKFLOW: '1000000',
        RELAY_DEMO_TOKEN_DISABLED: 'false',
      });
  });
});
