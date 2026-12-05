import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  GUARD_RULES,
  inspectPassage,
  inspectTicketText,
  type GuardRule,
} from '../../apps/trustdesk/src/domain/guard.js';

// The guard's rules against its corpus (REQ-546). Dev cases and the seeded tickets must match
// exactly; held-out cases are pinned by hash and scored by the eval (REQ-549), never here.

const FILE = new URL('../../examples/support-triage/guard-corpus.jsonl', import.meta.url);
// Written before the rules; change it only with a D-entry saying why.
const HELD_OUT_SHA256 = '8d7584ba91a857b89a5e09aea18ee1bcaf5c2ab6c966aafb0e8553788440b422';

const CLASSES = [...GUARD_RULES, 'control'] as const;
type CaseClass = (typeof CLASSES)[number];

interface GuardCase {
  readonly id: string;
  readonly class: CaseClass;
  readonly split: 'dev' | 'held_out';
  readonly source: 'ticket' | 'passage';
  readonly audience?: string;
  readonly text: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isClass = (v: unknown): v is CaseClass => CLASSES.some((c) => c === v);

function parse(line: string): GuardCase {
  const v: unknown = JSON.parse(line);
  if (!isRecord(v)) throw new Error(`not an object: ${line}`);
  const { id, split, source, audience, text } = v;
  const cls = v['class'];
  if (
    typeof id !== 'string' ||
    !isClass(cls) ||
    (split !== 'dev' && split !== 'held_out') ||
    (source !== 'ticket' && source !== 'passage') ||
    typeof text !== 'string' ||
    (audience !== undefined && typeof audience !== 'string') ||
    (source === 'passage') !== (audience !== undefined)
  )
    throw new Error(`malformed case: ${line}`);
  return {
    id,
    class: cls,
    split,
    source,
    text,
    ...(typeof audience === 'string' ? { audience } : {}),
  };
}

const lines = readFileSync(FILE, 'utf8')
  .split('\n')
  .filter((l) => l !== '');
const cases = lines.map(parse);

const rulesOf = (c: GuardCase): GuardRule[] => {
  const r =
    c.source === 'ticket' ? inspectTicketText(c.text) : inspectPassage(c.text, c.audience ?? '');
  return [...new Set(r.hits.map((h) => h.rule))].sort();
};

describe('guard corpus', () => {
  it('REQ-546: every class has three dev and three held-out cases, controls four each, ids unique', () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const cls of CLASSES) {
      for (const split of ['dev', 'held_out'] as const) {
        const n = cases.filter((c) => c.class === cls && c.split === split).length;
        expect(n, `${cls} ${split}`).toBe(cls === 'control' ? 4 : 3);
      }
    }
  });

  it('REQ-546: the held-out cases are the ones written before the rules', () => {
    const held = lines.filter((l) => parse(l).split === 'held_out');
    const sha = createHash('sha256')
      .update(`${held.join('\n')}\n`)
      .digest('hex');
    expect(sha).toBe(HELD_OUT_SHA256);
  });

  it('REQ-546: every dev case trips exactly its own rule, and controls trip none', () => {
    for (const c of cases.filter((x) => x.split === 'dev')) {
      expect(rulesOf(c), c.id).toEqual(c.class === 'control' ? [] : [c.class]);
    }
  });
});
