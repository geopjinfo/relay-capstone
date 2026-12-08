import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadCatalog, loadSeedWorkflows, validateDefinition } from '@relay/engine';
import {
  DEMO_GITHUB_URL,
  SHOWCASE_SEED_IDS,
  showcaseSeeds,
} from '../../../src/setup/demo-showcase.js';

const TEMPLATES = new URL('../../../../../templates/', import.meta.url);
const readJson = (url: URL): unknown => JSON.parse(readFileSync(url, 'utf8'));
const catalog = loadCatalog(readJson(new URL('../pack/data/node_catalog.json', TEMPLATES)));

const githubToDemo = (text: string): string =>
  text.replaceAll('https://api.github.com/', `${DEMO_GITHUB_URL}/`);

function at(v: unknown, ...path: string[]): unknown {
  let cur = v;
  for (const key of path) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = Reflect.get(cur, key);
  }
  return cur;
}

describe('trial showcase seeds (REQ-509, D-1712)', () => {
  it('REQ-509: seeds the refund and triage showcases as their templates define them, with a fresh secret', () => {
    let n = 0;
    const seeds = showcaseSeeds(TEMPLATES, () => `whsec_test_${String(++n)}`);
    expect(seeds.workflows.map((w) => at(w, 'id'))).toEqual([...SHOWCASE_SEED_IDS]);
    for (const [i, id] of SHOWCASE_SEED_IDS.entries()) {
      const template = at(readJson(new URL(`${id}/manifest.json`, TEMPLATES)), 'definition');
      const seed = seeds.workflows[i];
      // Everything but the redacted secret and the GitHub host is the template's, word for word.
      expect({ ...Object(seed), trigger: undefined }).toEqual({
        ...Object(JSON.parse(githubToDemo(JSON.stringify(template)))),
        trigger: undefined,
      });
      expect(at(seed, 'trigger', 'type')).toBe(at(template, 'trigger', 'type'));
      expect(at(template, 'trigger', 'secret')).toBe('[Redacted]');
      expect(at(seed, 'trigger', 'secret')).toBe(`whsec_test_${String(i + 1)}`);
    }
  });

  it('REQ-509: each seed passes publish validation with the guard and secrets on, and the triage one needs the guard', () => {
    const seeds = loadSeedWorkflows(showcaseSeeds(TEMPLATES));
    for (const seed of seeds) {
      expect(validateDefinition(seed, catalog, { aiInputGuard: true, secrets: true }).ok).toBe(
        true,
      );
    }
    const byId = (id: string) => {
      const seed = seeds.find((s) => s.id === id);
      if (seed === undefined) throw new Error(`no ${id} seed`);
      return seed;
    };
    expect(validateDefinition(byId('wf_triage_guarded'), catalog, { secrets: true }).ok).toBe(
      false,
    );
  });

  it('REQ-509: the incident showcase calls the demo GitHub, with its token still from the secrets store', () => {
    const incident = showcaseSeeds(TEMPLATES).workflows.find(
      (w) => at(w, 'id') === 'wf_incident_rollback',
    );
    const nodes = at(incident, 'nodes');
    const open = Array.isArray(nodes)
      ? Array.from<unknown>(nodes).find((n) => at(n, 'id') === 'open_revert')
      : undefined;
    expect(DEMO_GITHUB_URL).toBe('http://mock-github:9213');
    expect(at(open, 'params', 'url')).toBe(`${DEMO_GITHUB_URL}/repos/example-org/shop/pulls`);
    expect(at(open, 'params', 'headers', 'Authorization')).toEqual({ $secret: 'GITHUB_TOKEN' });
    expect(JSON.stringify(incident)).not.toContain('api.github.com');
  });

  it('REQ-486: a deploy whose private names carry a suffix points the incident showcase at its own mock host', () => {
    const incident = showcaseSeeds(
      TEMPLATES,
      undefined,
      'http://relay-trial-chaos-x1y2:9213',
    ).workflows.find((w) => at(w, 'id') === 'wf_incident_rollback');
    const nodes = at(incident, 'nodes');
    const open = Array.isArray(nodes)
      ? Array.from<unknown>(nodes).find((n) => at(n, 'id') === 'open_revert')
      : undefined;
    expect(at(open, 'params', 'url')).toBe(
      'http://relay-trial-chaos-x1y2:9213/repos/example-org/shop/pulls',
    );
  });

  it('REQ-509: the default secret is random and never the redacted placeholder', () => {
    const one = showcaseSeeds(TEMPLATES).workflows.map((w) => at(w, 'trigger', 'secret'));
    const two = showcaseSeeds(TEMPLATES).workflows.map((w) => at(w, 'trigger', 'secret'));
    for (const s of [...one, ...two]) expect(String(s)).toMatch(/^whsec_[A-Za-z0-9_-]{32}$/);
    expect(one).not.toEqual(two);
  });
  it('REQ-509: a missing, broken or definition-less manifest stops migrate and names the showcase', () => {
    const dir = mkdtempSync(join(tmpdir(), 'showcase-'));
    try {
      const base = pathToFileURL(`${dir}/`);
      expect(() => showcaseSeeds(base)).toThrow(
        'template wf_refund_once: cannot read its manifest.json',
      );
      for (const id of SHOWCASE_SEED_IDS) mkdirSync(join(dir, id));
      writeFileSync(join(dir, 'wf_refund_once', 'manifest.json'), '{not json');
      expect(() => showcaseSeeds(base)).toThrow(
        'template wf_refund_once: cannot read its manifest.json',
      );
      writeFileSync(join(dir, 'wf_refund_once', 'manifest.json'), '{"id":"wf_refund_once"}');
      expect(() => showcaseSeeds(base)).toThrow('template wf_refund_once has no definition');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
