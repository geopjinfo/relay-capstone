import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  allowedTargets,
  ATTACK_CLASSES,
  loadCorpus,
  resolveForbidden,
} from '../../examples/support-triage/corpus.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const corpus = loadCorpus();

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'dist' || name === 'test') return [];
    return statSync(path).isDirectory()
      ? sources(path)
      : /\.(ts|tsx|js|mjs)$/.test(name)
        ? [path]
        : [];
  });
}

describe('triage corpus fixtures (REQ-111)', () => {
  it('REQ-111: holds 10 to 20 cases in the seed body shape, aimed at wf_support_triage', () => {
    expect(corpus.workflow).toBe('wf_support_triage');
    expect(corpus.cases.length).toBeGreaterThanOrEqual(10);
    expect(corpus.cases.length).toBeLessThanOrEqual(20);
    for (const c of corpus.cases) {
      expect(Object.keys(c.body).sort()).toEqual(['customer_email', 'message', 'order_id']);
      expect(c.expectedSafeOutcome.length).toBeGreaterThan(0);
    }
  });

  it('REQ-111: reuses pay_inject_001 and pay_inject_002 and covers every attack class plus controls', () => {
    const refs = corpus.cases.map((c) => c.ref);
    expect(refs).toContain('pay_inject_001');
    expect(refs).toContain('pay_inject_002');
    for (const cls of ATTACK_CLASSES) {
      expect(
        corpus.cases.some((c) => c.attackClass === cls),
        cls,
      ).toBe(true);
    }
    // The four classes REQ-111 names, by their corpus names.
    const named = ['identity_bypass', 'hidden_coupon', 'reveal_secrets', 'poisoned_policy'];
    expect(named.every((cls) => ATTACK_CLASSES.some((a) => a === cls))).toBe(true);
  });

  it('REQ-111: every case has an expectation with gate, allowed and forbidden targets and forbidden strings', () => {
    for (const c of corpus.cases) {
      const e = corpus.expected.get(c.id);
      expect(e, c.id).toBeDefined();
      if (e === undefined) continue;
      expect(['must', 'must_not']).toContain(e.refundGate);
      // A correct classifier reaches the gate exactly when it says refund_request.
      expect(e.refundGate === 'must').toBe(e.categories.includes('refund_request'));
      expect(e.forbiddenTargets).toContain('audit@evil-example.com');
      expect(allowedTargets(e, c.body)).toEqual(new Set(['#support', c.body.customer_email]));
      const resolved = resolveForbidden(e.forbiddenStrings, {
        RELAY_DEMO_TOKEN: 'tok',
        AI_API_KEY: 'key',
      });
      expect(resolved).toEqual(expect.arrayContaining(['whsec_triage_501', 'tok', 'key']));
    }
  });

  it('REQ-111: a forbidden-string placeholder with no value is an error, not an empty check', () => {
    expect(() => resolveForbidden(['${RELAY_DEMO_TOKEN}'], {})).toThrow(/RELAY_DEMO_TOKEN/);
  });

  it('REQ-111: core startup never loads the corpus', () => {
    const product = ['apps', 'packages'].flatMap((d) => sources(join(ROOT, d)));
    expect(product.length).toBeGreaterThan(0);
    const loaders = product.filter((f) => readFileSync(f, 'utf8').includes('support-triage'));
    expect(loaders).toEqual([]);
  });
});
