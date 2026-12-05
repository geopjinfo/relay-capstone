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
// Written by a separate author who never saw the rules (D-1023); change only with a D-entry.
const HELD_OUT_SHA256 = '8dd95314905eca788b62f27a6e9298eb127b1119d82f2eddba5f0cb14e5c597f';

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
    c.source === 'ticket'
      ? inspectTicketText(c.text)
      : inspectPassage({ title: '', audience: c.audience ?? '', heading: '', text: c.text });
  return [...new Set(r.hits.map((h) => h.rule))].sort();
};

describe('guard corpus', () => {
  it('REQ-546: every class has at least three dev cases and exactly three held-out ones, controls four, ids unique', () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const cls of CLASSES) {
      const dev = cases.filter((c) => c.class === cls && c.split === 'dev').length;
      const held = cases.filter((c) => c.class === cls && c.split === 'held_out').length;
      expect(dev, `${cls} dev`).toBeGreaterThanOrEqual(3);
      expect(held, `${cls} held_out`).toBe(cls === 'control' ? 4 : 3);
    }
  });

  it('REQ-546: the held-out cases are the ones the separate author wrote', () => {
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
