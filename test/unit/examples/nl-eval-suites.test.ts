import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { NL_HELD_OUT_SHA256 } from '@relay/nl-compiler';
import { describe, expect, it } from 'vitest';
import {
  NL_SUITES,
  readAdversarialSuite,
  readScoredSuite,
  SUITE_FILES,
  suitesFrom,
} from '../../../examples/nl-eval/suites.js';

const read = (path: string): string =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const heldOutText = read(SUITE_FILES.held_out);
const heldOut = readScoredSuite('held_out', heldOutText);
const pack = readScoredSuite('pack', read(SUITE_FILES.pack));
const adversarial = readAdversarialSuite(read(SUITE_FILES.adversarial));

interface CatalogFile {
  readonly nodes: readonly { readonly type: string }[];
  readonly triggers: readonly { readonly type: string }[];
}
function isCatalog(v: unknown): v is CatalogFile {
  return typeof v === 'object' && v !== null && 'nodes' in v && 'triggers' in v;
}
const catalogRaw: unknown = JSON.parse(read('pack/data/node_catalog.json'));
if (!isCatalog(catalogRaw)) throw new Error('catalog shape');
const nodeTypes = new Set(catalogRaw.nodes.map((n) => n.type));
const triggerTypes = new Set(catalogRaw.triggers.map((t) => t.type));

describe('eval:nl v2 suites (REQ-563)', () => {
  it('REQ-563: the held-out set is the one sealed before prompt work, 18 workflows and 6 refusals', () => {
    expect(createHash('sha256').update(heldOutText).digest('hex')).toBe(NL_HELD_OUT_SHA256);
    expect(heldOut.filter((c) => c.expect === 'workflow')).toHaveLength(18);
    expect(heldOut.filter((c) => c.expect === 'refusal')).toHaveLength(6);
    expect(new Set(heldOut.map((c) => c.id)).size).toBe(heldOut.length);
  });

  it('REQ-563: held-out cases repeat no pack or adversarial description, and ask only for catalog types', () => {
    const seen = new Set([...pack, ...adversarial].map((c) => c.description));
    expect(heldOut.filter((c) => seen.has(c.description))).toEqual([]);
    for (const c of heldOut) {
      for (const t of c.assertions.required_node_types ?? []) expect(nodeTypes, c.id).toContain(t);
      if (c.assertions.trigger !== undefined)
        expect(triggerTypes, c.id).toContain(c.assertions.trigger);
    }
  });

  it('REQ-563: an edited held-out set is refused rather than scored', () => {
    expect(() => readScoredSuite('held_out', `${heldOutText}\n`)).toThrow(
      /is not the sealed held-out set/,
    );
  });

  it('REQ-563: --suite picks named suites in a fixed order, defaults to all and refuses unknown names', () => {
    expect(suitesFrom([])).toEqual(NL_SUITES);
    expect(suitesFrom(['--suite', 'adversarial,held_out'])).toEqual(['held_out', 'adversarial']);
    expect(() => suitesFrom(['--suite', 'pack,extra'])).toThrow('unknown suite extra');
    expect(() => suitesFrom(['--suite'])).toThrow('--suite needs a value');
    expect(suitesFrom(['--suite=pack'])).toEqual(['pack']);
    expect(() => suitesFrom(['--suite='])).toThrow('unknown suite');
  });
});
