import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// REQ-491: the chaos controls exist only in the demo overlay, and only the gate holds Docker.

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? Array.from<unknown>(v) : []);

function filesUnder(dir: string): string[] {
  return readdirSync(join(repoRoot, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(repoRoot, path)).isDirectory() ? filesUnder(path) : [path];
  });
}

const TOKENS = {
  RELAY_DEMO_TOKEN: 'x'.repeat(43),
  RELAY_CHAOS_TOKEN: 'c'.repeat(40),
  CHAOS_GATE_TOKEN: 'g'.repeat(40),
  RELAY_DEMO_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
  RELAY_DEMO_GITHUB_TOKEN: 'h'.repeat(40),
};

/** Services as compose resolves them, with every profile on. */
function services(files: readonly string[]): Record<string, Record<string, unknown>> {
  const profiles = ['addons', 'observability', 'email', 'scale', 'site', 'demo'].flatMap((p) => [
    '--profile',
    p,
  ]);
  const out = execFileSync(
    'docker',
    ['compose', ...files.flatMap((f) => ['-f', f]), ...profiles, 'config', '--format', 'json'],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, ...TOKENS } },
  );
  const all = record(record(JSON.parse(out)).services);
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, record(v)]));
}

// Alloy (observability profile) reads container logs through the socket, read-only.
const SOCKET_READERS_WITHOUT_DEMO = ['alloy'];

const mountsDocker = (s: Record<string, unknown>) =>
  list(s.volumes).some((v) => record(v).source === '/var/run/docker.sock');

describe('REQ-491: chaos controller isolation', () => {
  it('REQ-491: the api and worker have no route to it and cannot load it', () => {
    for (const app of ['api', 'worker']) {
      for (const file of filesUnder(`apps/${app}/src`))
        expect(read(file), file).not.toMatch(/chaos|docker\.sock|relay\.chaos/i);
      const pkg = record(JSON.parse(read(`apps/${app}/package.json`)));
      expect(Object.keys(record(pkg.dependencies)), app).not.toContain('@relay/chaos');
      // Each image installs and deploys only its own package's dependency tree.
      expect(read(`apps/${app}/Dockerfile`)).not.toMatch(/chaos/i);
    }
  });

  it('REQ-491: the graded and production stacks have no chaos service, socket or label', () => {
    const core = services(['compose.yaml']);
    for (const [name, s] of Object.entries(core)) {
      expect(name).not.toMatch(/chaos/);
      expect(JSON.stringify(s.labels ?? {}), name).not.toContain('relay.chaos');
    }
    // Only the observability profile's log collector reads the socket, and it can't reach chaos.
    expect(SOCKET_READERS_WITHOUT_DEMO.filter((n) => mountsDocker(core[n] ?? {}))).toEqual(
      Object.keys(core).filter((n) => mountsDocker(core[n] ?? {})),
    );
    for (const file of filesUnder('deploy/helm/relay'))
      expect(read(file), file).not.toMatch(/chaos|docker\.sock/i);
  });

  it('REQ-491: under the demo overlay only the gate holds the Docker socket, on an internal network', () => {
    const demo = services(['compose.yaml', 'compose.demo.yaml']);
    const added = Object.entries(demo)
      .filter(([name, s]) => mountsDocker(s) && !SOCKET_READERS_WITHOUT_DEMO.includes(name))
      .map(([name]) => name);
    expect(added).toEqual(['chaos-gate']);
    const gate = demo['chaos-gate'] ?? {};
    expect(Object.keys(record(gate.networks))).toEqual(['chaos']);
    expect(list(gate.ports)).toEqual([]);
    expect(list(gate.cap_add)).toEqual([]);
    expect(list(gate.cap_drop)).toEqual(['ALL']);
    expect(gate.read_only).toBe(true);
    expect(gate.privileged ?? false).toBe(false);
    expect(read('compose.demo.yaml')).toMatch(/networks:\n {2}chaos:\n {4}internal: true/);
  });

  it('REQ-491: the chaos services run under the demo profile only, and only workers are labelled', () => {
    const demo = services(['compose.yaml', 'compose.demo.yaml']);
    for (const name of ['chaos', 'chaos-gate']) {
      expect(list(demo[name]?.profiles), name).toEqual(['demo']);
      expect(list(demo[name]?.ports), name).toEqual([]);
    }
    const labelled = Object.entries(demo)
      .filter(([, s]) => record(s.labels)['relay.chaos'] === 'allowed')
      .map(([name]) => name);
    expect(labelled).toEqual(['worker']);
  });

  it('REQ-491: the gate is scoped to its own compose project and keeps its last kill on a volume', () => {
    const demo = services(['compose.yaml', 'compose.demo.yaml']);
    const gate = demo['chaos-gate'] ?? {};
    const env = record(gate.environment);
    // `config` resolves COMPOSE_PROJECT_NAME to the project, here the folder's name by default.
    expect(env.CHAOS_GATE_PROJECT).toMatch(/^[a-z0-9][a-z0-9_-]*$/);
    expect(read('compose.demo.yaml')).toContain('CHAOS_GATE_PROJECT: ${COMPOSE_PROJECT_NAME:?');
    expect(env.CHAOS_GATE_STATE_FILE).toBe('/state/last-kill');
    const state = list(gate.volumes)
      .map(record)
      .find((v) => v.target === '/state');
    expect(state).toMatchObject({ type: 'volume', source: 'chaos-gate-state' });
    // The state volume is the gate's own: no other service mounts it.
    for (const [name, s] of Object.entries(demo)) {
      if (name === 'chaos-gate') continue;
      expect(
        list(s.volumes)
          .map(record)
          .some((v) => v.source === 'chaos-gate-state'),
        name,
      ).toBe(false);
    }
  });
});
