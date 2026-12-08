import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repo = new URL('../../../', import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, repo), 'utf8');

const nodeVersion = text('.node-version').trim();
const dockerfiles = readdirSync(new URL('apps/', repo), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => `apps/${d.name}/Dockerfile`)
  .filter((p) => {
    try {
      text(p);
      return true;
    } catch {
      return false;
    }
  });

const pkg: unknown = JSON.parse(text('package.json'));
const field = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>(
    (v, k) => (typeof v === 'object' && v !== null ? Reflect.get(v, k) : undefined),
    value,
  );

const corepackPins = (body: string): string[] =>
  [...body.matchAll(/npm install --global --ignore-scripts corepack@(\S+)/g)].map(
    (m) => m[1] ?? '',
  );

describe('one Node version everywhere (REQ-277)', () => {
  it('REQ-277: .node-version names an exact Node 26 release and engines pins the same one', () => {
    expect(nodeVersion).toMatch(/^26\.\d+\.\d+$/);
    expect(field(pkg, 'engines', 'node')).toBe(nodeVersion);
    expect(text('.npmrc')).toMatch(/^engine-strict=true$/m);
  });

  it('REQ-277: @types/node follows the runtime major', () => {
    const types = String(field(pkg, 'devDependencies', '@types/node'));
    expect(types).toMatch(/^\d+\.\d+\.\d+$/);
    expect(types.split('.')[0]).toBe(nodeVersion.split('.')[0]);
  });

  it('REQ-277: every image builds and runs on the .node-version release, pinned by digest', () => {
    expect(dockerfiles.length).toBeGreaterThanOrEqual(6);
    const pinned = new RegExp(
      `^ARG NODE_IMAGE=node:${nodeVersion.replaceAll('.', '\\.')}-slim@sha256:[0-9a-f]{64}$`,
      'm',
    );
    const digests = new Set<string>();
    for (const file of dockerfiles) {
      const body = text(file);
      expect(body, file).toMatch(pinned);
      // A Node stage starts from that one pinned base, never a literal image.
      expect(body, file).not.toMatch(/^FROM node:/m);
      digests.add(body.match(/^ARG NODE_IMAGE=(\S+)$/m)?.[1] ?? '');
    }
    expect([...digests]).toHaveLength(1);
  });

  it('REQ-277: Node 26 has no bundled Corepack, so each build installs one pinned copy before enabling it', () => {
    const pins = new Set<string>();
    for (const file of dockerfiles) {
      const body = text(file);
      const found = corepackPins(body);
      expect(found, file).toHaveLength(1);
      // Behind a TLS-intercepting proxy the npm fetch needs the build's CA secret.
      expect(body, file).toMatch(
        /--mount=type=secret,id=extra_ca,required=false \\\n[^\n]*NODE_EXTRA_CA_CERTS[^\n]*\\\n\s*npm install --global --ignore-scripts corepack@/,
      );
      for (const pin of found) pins.add(pin);
      expect(body.indexOf('corepack@'), file).toBeLessThan(body.indexOf('corepack enable'));
      expect(body.indexOf('corepack enable'), file).toBeLessThan(body.indexOf('pnpm install'));
    }
    const action = text('.github/actions/relay-preview/action.yml');
    const actionPins = corepackPins(action);
    expect(actionPins).toHaveLength(1);
    for (const pin of actionPins) pins.add(pin);
    expect([...pins]).toHaveLength(1);
    expect([...pins][0]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(action.indexOf('corepack@')).toBeGreaterThanOrEqual(0);
    expect(action.indexOf('corepack@')).toBeLessThan(action.indexOf('corepack pnpm install'));
  });

  it('REQ-277: the relay-preview Action sets up the same Node release as the repo', () => {
    const action: unknown = parse(text('.github/actions/relay-preview/action.yml'));
    const steps: unknown = field(action, 'runs', 'steps');
    const list: unknown[] = Array.isArray(steps) ? steps : [];
    const setup = list.find((s) => String(field(s, 'uses')).startsWith('actions/setup-node@'));
    expect(String(field(setup, 'with', 'node-version'))).toBe(nodeVersion);
  });

  it('REQ-277: the CI jobs read the version from .node-version, not a literal', () => {
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/nightly-drills.yml']) {
      const body = text(file);
      expect(body, file).toContain('node-version-file: .node-version');
      expect(body, file).not.toMatch(/node-version:\s*['"]?\d/);
    }
  });
});
