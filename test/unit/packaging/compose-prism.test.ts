import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? Array.from<unknown>(v) : []);

/** A compose file as compose resolves it, with neither the caller's env nor a local .env. */
function resolved(args: readonly string[], env: Record<string, string> = {}) {
  const cli = ['compose', '--env-file', '/dev/null', ...args, 'config', '--format', 'json'];
  const out = execFileSync('docker', cli, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', ...env },
  });
  return record(JSON.parse(out));
}

interface Block {
  readonly name: string;
  readonly text: string;
}

/** Splits YAML text into blocks at each line `start` matches; comments above a key go with it. */
function blocks(lines: readonly string[], start: RegExp): Block[] {
  const out: { name: string; lines: string[] }[] = [];
  const head: string[] = [];
  let pending: string[] = [];
  for (const line of lines) {
    const m = start.exec(line);
    if (m !== null) {
      out.push({ name: m[1] ?? '', lines: [...pending, line] });
      pending = [];
    } else if (/^\s*#/.test(line) || line.trim() === '') {
      pending.push(line);
    } else {
      (out.at(-1)?.lines ?? head).push(...pending, line);
      pending = [];
    }
  }
  return out.map((b) => ({ name: b.name, text: b.lines.join('\n').trim() }));
}

/** The pgdata entry of the top-level volumes, the one graded Postgres uses. */
function pgdata(volumes: string): string {
  const lines = volumes.split('\n');
  const at = lines.indexOf('  pgdata:');
  if (at === -1) return '';
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => !/^ {4}/.test(l));
  return ['volumes:', ...lines.slice(at, at + 1 + (end === -1 ? rest.length : end))].join('\n');
}

// The lines v2 added to each core service, each defaulting to v1's behaviour: graded, no demo
// seed flag (REQ-201, REQ-276). Each must appear once in its own service and nowhere else.
const V2_LINES: Readonly<Record<string, readonly string[]>> = {
  migrate: [
    "      # Production publishes the pack's demo workflows only with RELAY_SEED_DEMO=true (REQ-276).",
    '      RELAY_PROFILE: ${RELAY_PROFILE:-graded}',
    '      RELAY_SEED_DEMO: ${RELAY_SEED_DEMO:-}',
  ],
  api: [
    '      # The images set NODE_ENV=production, which needs an explicit profile (REQ-201, D-271).',
    '      RELAY_PROFILE: ${RELAY_PROFILE:-graded}',
    // Postgres unless set, and graded refuses redis (REQ-587).
    '      # REQ-587: `RELAY_ADAPTERS=redis` with `--profile scale` (production only). The api falls',
    "      # back to Postgres while Valkey is down, so it doesn't wait for it.",
    '      RELAY_ADAPTERS: ${RELAY_ADAPTERS:-postgres}',
    '      RELAY_REDIS_URL: redis://valkey:6379',
  ],
  worker: ['      RELAY_PROFILE: ${RELAY_PROFILE:-graded}'],
};

// v2 lines that replace a v1 line in place: the Postgres image moved to pgvector on the same
// major (REQ-475, D-1662). Each is put back to its v1 text before hashing, so nothing else may move.
const V2_SWAPPED: Readonly<Record<string, readonly (readonly [v1: string, v2: string])[]>> = {
  postgres: [
    [
      '    image: postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d',
      '    image: pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f',
    ],
  ],
};

function withoutV2(service: Block, added: typeof V2_LINES): string {
  const lines = service.text.split('\n');
  for (const [v1, v2] of V2_SWAPPED[service.name] ?? []) {
    const at = lines.indexOf(v2);
    if (at === -1) return `${service.text}\nmissing: ${v2}`;
    lines[at] = v1;
  }
  for (const line of added[service.name] ?? []) {
    const at = lines.indexOf(line);
    // A listed line that's gone is left in the hash input as a marker, so the pin fails.
    if (at === -1) return `${service.text}\nmissing: ${line}`;
    lines.splice(at, 1);
  }
  return lines.join('\n');
}

/** The text graded runs on: the project name, the anchors core services use, every unprofiled service and its volume. */
function coreText(
  compose: string,
  added: typeof V2_LINES = V2_LINES,
): { readonly text: string; readonly services: string[] } {
  const top = blocks(compose.split('\n'), /^([a-z][\w-]*):/);
  const section = top.find((b) => b.name === 'services')?.text ?? '';
  const services = blocks(section.split('\n').slice(1), /^ {2}([a-z][\w-]*):\s*$/).filter(
    (b) => !/\n\s+profiles: \[/.test(b.text),
  );
  const kept = top.filter((b) => ['name', 'x-logging', 'x-app', 'x-worker-image'].includes(b.name));
  return {
    text: [
      ...kept.map((b) => `${b.name}\n${b.text}`),
      ...services.map((b) => `${b.name}\n${withoutV2(b, added)}`),
      pgdata(top.find((b) => b.name === 'volumes')?.text ?? ''),
    ].join('\n\n'),
    services: services.map((b) => b.name),
  };
}

// sha256 of coreText(compose.yaml at the v1.0-graded tag), read with no V2 lines.
const V1_CORE_SHA256 = 'e44d96b97fa73f9064533be5e7218dc5a53a5af682df6731358c38bcf03010c2';

describe("compose.yaml's graded services", () => {
  it("REQ-520: the unprofiled services are v1.0-graded's bytes, apart from the v2 profile lines", () => {
    const core = coreText(readFileSync(new URL('../../../compose.yaml', import.meta.url), 'utf8'));
    expect(core.services).toEqual([
      'postgres',
      'mock-world',
      'mock-llm',
      'migrate',
      'api',
      'worker',
    ]);
    expect(createHash('sha256').update(core.text).digest('hex')).toBe(V1_CORE_SHA256);
  });

  it("REQ-520: with no profile set, every core service's env resolves to v1's graded values", () => {
    const services = record(resolved([], { RELAY_DEMO_TOKEN: 'x'.repeat(43) }).services);
    expect(Object.keys(services).sort()).toEqual(
      ['api', 'migrate', 'mock-llm', 'mock-world', 'postgres', 'worker'].sort(),
    );
    for (const name of ['migrate', 'api', 'worker']) {
      const env = record(record(services[name]).environment);
      expect(env['RELAY_PROFILE'], name).toBe('graded');
      expect(JSON.stringify(env), name).not.toMatch(/prism/i);
    }
    expect(record(record(services['migrate']).environment)['RELAY_SEED_DEMO']).toBe('');
  });
});

describe('compose.prism.yaml', () => {
  const config = resolved(['-f', 'compose.prism.yaml'], { PRISM_GATEWAY_PASSWORD: 'p'.repeat(32) });
  const services = Object.entries(record(config.services)).map(
    ([name, raw]) => [name, record(raw)] as const,
  );
  const service = (name: string) => record(record(config.services)[name]);
  const base = record(resolved([], { RELAY_DEMO_TOKEN: 'x'.repeat(43) }).services);

  it('REQ-520: starts Postgres, prism-migrate, prism-lite and two mocks, and no Relay service', () => {
    expect(services.map(([name]) => name).sort()).toEqual(
      ['postgres', 'prism-alpha', 'prism-beta', 'prism-lite', 'prism-migrate'].sort(),
    );
    expect(config.name).toBe('relay-prism');
    for (const [name, raw] of services) {
      // No Relay image, build or variable: only the gateway's image is built here.
      const image = String(raw.image);
      expect(image, name).not.toMatch(/^relay-(api|worker|console|trustdesk|site)/);
      const dockerfile = record(raw.build)['dockerfile'];
      if (dockerfile !== undefined) expect(dockerfile, name).toBe('apps/prism-lite/Dockerfile');
      expect(Object.keys(record(raw.environment)).join(' '), name).not.toMatch(/\bRELAY_/);
      // Nothing outside this file: every dependency is one of its own services.
      for (const dep of Object.keys(record(raw.depends_on)))
        expect(record(config.services), `${name} -> ${dep}`).toHaveProperty(dep);
    }
  });

  it('REQ-520: prism-migrate waits on Postgres only and runs once', () => {
    const deps = record(service('prism-migrate').depends_on);
    expect(Object.keys(deps)).toEqual(['postgres']);
    expect(record(deps['postgres']).condition).toBe('service_healthy');
    expect(service('prism-migrate').command).toEqual(['node', 'dist/migrate-main.js']);
    expect(service('prism-migrate').restart).toBe('no');
    expect(record(service('prism-lite').depends_on)).toMatchObject({
      'prism-migrate': { condition: 'service_completed_successfully' },
      'prism-alpha': { condition: 'service_healthy' },
      'prism-beta': { condition: 'service_healthy' },
    });
  });

  it('REQ-520: the gateway reaches its own mocks as prism_gateway, and the owner URL stays with the migration', () => {
    const lite = record(service('prism-lite').environment);
    expect(lite).toMatchObject({
      PRISM_ALPHA_URL: 'http://prism-alpha:9101/v1',
      PRISM_BETA_URL: 'http://prism-beta:9102/v1',
      PRISM_DATABASE_URL: `postgres://prism_gateway:${'p'.repeat(32)}@postgres:5432/prism`,
      NODE_ENV: 'production',
    });
    expect(String(record(service('prism-migrate').environment).PRISM_DATABASE_URL)).toMatch(
      /^postgres:\/\/prism:/,
    );
    for (const [name, port] of [
      ['prism-alpha', '9101'],
      ['prism-beta', '9102'],
    ] as const) {
      const command = list(service(name).command).map(String);
      expect(command.slice(-4), name).toEqual(['--port', port, '--name', name.slice(6)]);
      expect(list(record(service(name).healthcheck).test).join(' '), name).toContain(
        `http://127.0.0.1:${port}/health`,
      );
    }
  });

  it('REQ-521: only the showcase seeds the bundled pack; the add-on profile seeds none', () => {
    expect(record(service('prism-migrate').environment)['PRISM_PACK_DIR']).toBe(
      '/relay/apps/prism-lite/data',
    );
    expect(record(service('prism-lite').environment)).not.toHaveProperty('PRISM_PACK_DIR');
    const addons = record(
      resolved(['--profile', 'addons'], { RELAY_DEMO_TOKEN: 'x'.repeat(43) }).services,
    );
    for (const [name, raw] of Object.entries(addons)) {
      expect(record(record(raw).environment), name).not.toHaveProperty('PRISM_PACK_DIR');
    }
  });

  it('REQ-520: publishes on 127.0.0.1 only, on ports compose.yaml never uses', () => {
    const published = (s: Record<string, unknown>) =>
      list(s.ports).map((p) => ({
        hostIp: record(p).host_ip,
        port: String(record(p).published),
      }));
    const own = services.flatMap(([, raw]) => published(raw));
    expect(own.map((p) => p.port).sort()).toEqual(['8091', '9101', '9102']);
    for (const p of own) expect(p.hostIp).toBe('127.0.0.1');
    // Every profile of the base file, so the showcase can run beside any of them.
    const all = record(
      resolved(['--profile', 'addons', '--profile', 'observability', '--profile', 'site'], {
        RELAY_DEMO_TOKEN: 'x'.repeat(43),
      }).services,
    );
    const taken = Object.values(all).flatMap((s) => published(record(s)).map((p) => p.port));
    for (const p of own) expect(taken, p.port).not.toContain(p.port);
    expect(Object.keys(base)).not.toContain('prism-lite');
  });

  it('REQ-520: pinned images, rotated logs, and the gateway images locked down like the add-on profile', () => {
    for (const [name, raw] of services) {
      const image = String(raw.image);
      if (!image.startsWith('relay-'))
        expect(image, name).toMatch(/^[a-z0-9./-]+:[0-9][\w.-]*@sha256:[0-9a-f]{64}$/);
      expect(record(raw.logging).driver, name).toBe('json-file');
    }
    for (const name of ['prism-migrate', 'prism-lite']) {
      const raw = service(name);
      expect(raw.read_only, name).toBe(true);
      expect(raw.cap_drop, name).toEqual(['ALL']);
      expect(raw.init, name).toBe(true);
      expect(raw.security_opt, name).toEqual(['no-new-privileges:true']);
    }
    expect(list(record(service('prism-lite').healthcheck).test).join(' ')).toContain(
      'http://127.0.0.1:8090/health',
    );
  });

  it('REQ-532: the admin token and the demo key limits come from the env, with the admin API off by default', () => {
    expect(record(service('prism-lite').environment)['PRISM_ADMIN_TOKEN']).toBe('');
    const migrate = record(service('prism-migrate').environment);
    expect([migrate['PRISM_DEMO_RPM'], migrate['PRISM_DEMO_BUDGET_MICROS']]).toEqual([
      '60',
      '5000000',
    ]);
  });

  it('REQ-520: the gateway login comes from the env, never a default in the file', () => {
    const text = readFileSync(new URL('../../../compose.prism.yaml', import.meta.url), 'utf8');
    expect(text).not.toMatch(/prism_gateway:[^$]/);
    const init = readFileSync(
      new URL('../../../deploy/prism-showcase/initdb/10-gateway-login.sh', import.meta.url),
      'utf8',
    );
    expect(init).toContain("CREATE ROLE prism_gateway LOGIN CONNECTION LIMIT 10 PASSWORD :'pw';");
    expect(init).toMatch(/\*\[!A-Za-z0-9\]\*\)/);
  });
});
