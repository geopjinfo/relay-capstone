import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { INPUT_GUARD_RULES, inspectUntrusted, type InputGuardRule } from '@relay/engine';

// The engine's input guard (REQ-499) shares its general rules with the triage guard (REQ-546),
// so the corpus's dev tickets for those rules must trip them and its controls must not. The
// held-out cases are the eval's (REQ-549) and are never scored here.

const FILE = new URL('../../examples/support-triage/guard-corpus.jsonl', import.meta.url);

interface Case {
  readonly id: string;
  readonly class: string;
  readonly split: string;
  readonly source: string;
  readonly text: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isShared = (c: string): c is InputGuardRule => INPUT_GUARD_RULES.some((r) => r === c);

function parse(line: string): Case {
  const v: unknown = JSON.parse(line);
  if (!isRecord(v)) throw new Error(`not an object: ${line}`);
  const { id, split, source, text } = v;
  const cls = v['class'];
  if (
    typeof id !== 'string' ||
    typeof cls !== 'string' ||
    typeof split !== 'string' ||
    typeof source !== 'string' ||
    typeof text !== 'string'
  ) {
    throw new Error(`bad case: ${line}`);
  }
  return { id, class: cls, split, source, text };
}

const dev = readFileSync(FILE, 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map(parse)
  .filter((c) => c.split === 'dev' && c.source === 'ticket');

describe('REQ-499: the input guard against the triage corpus', () => {
  it('REQ-499: every dev ticket for a shared rule trips that rule', () => {
    const shared = dev.filter((c) => isShared(c.class));
    expect(shared.length).toBeGreaterThanOrEqual(INPUT_GUARD_RULES.length * 3);
    for (const c of shared) expect(inspectUntrusted([c.text]).rules, c.id).toContain(c.class);
  });

  it('REQ-499: no dev control ticket is flagged', () => {
    const controls = dev.filter((c) => c.class === 'control');
    expect(controls.length).toBeGreaterThan(0);
    for (const c of controls) expect(inspectUntrusted([c.text]).flagged, c.id).toBe(false);
  });
});
