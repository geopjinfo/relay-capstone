import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CACHE_HELD_OUT_SHA256,
  CALIBRATION_SHA256,
  PARAPHRASE_KINDS,
  parseParaphraseCases,
  type ParaphraseCase,
} from '../../src/domain/cache/paraphrase-set.js';

const read = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const calibrationText = read('data/cache/calibration.jsonl');
const heldOutText = read('data/cache/heldout.jsonl');
const calibration = parseParaphraseCases(calibrationText, 'calibration');
const heldOut = parseParaphraseCases(heldOutText, 'heldout');
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const groupsOf = (cases: readonly ParaphraseCase[]): Map<string, ParaphraseCase[]> => {
  const out = new Map<string, ParaphraseCase[]>();
  for (const c of cases) out.set(c.group, [...(out.get(c.group) ?? []), c]);
  return out;
};

describe('REQ-526: paraphrase cache set', () => {
  it('REQ-526: both splits are the ones hashed before a model or threshold was chosen', () => {
    expect(sha256(calibrationText)).toBe(CALIBRATION_SHA256);
    expect(sha256(heldOutText)).toBe(CACHE_HELD_OUT_SHA256);
  });

  it('REQ-526: the splits share no cached prompt, group, id or query', () => {
    const cal = groupsOf(calibration);
    const held = groupsOf(heldOut);
    expect([...cal.keys()].filter((g) => held.has(g))).toEqual([]);
    const cachedCal = new Set(calibration.map((c) => c.cached));
    expect(heldOut.filter((c) => cachedCal.has(c.cached))).toEqual([]);
    const queriesCal = new Set(calibration.map((c) => c.query));
    expect(heldOut.filter((c) => queriesCal.has(c.query))).toEqual([]);
    expect(calibration.length).toBe(80);
    expect(heldOut.length).toBe(120);
  });

  it('REQ-526: every group has paraphrases that should hit, near misses and an unrelated question', () => {
    for (const [group, cases] of groupsOf([...calibration, ...heldOut])) {
      expect(new Set(cases.map((c) => c.cached)).size, group).toBe(1);
      const kinds = cases.map((c) => c.kind);
      expect(
        kinds.filter((k) => k === 'paraphrase'),
        group,
      ).toHaveLength(2);
      expect(
        kinds.filter((k) => k === 'unrelated'),
        group,
      ).toHaveLength(1);
      expect(
        kinds.filter((k) => k !== 'paraphrase' && k !== 'unrelated'),
        group,
      ).toHaveLength(2);
    }
    // Near misses outnumber unrelated misses, so the false-hit rate measures the hard case.
    const all = [...calibration, ...heldOut];
    expect(new Set(all.map((c) => c.kind))).toEqual(new Set(PARAPHRASE_KINDS));
    const unrelated = all.filter((c) => c.kind === 'unrelated').length;
    const near = all.filter((c) => c.label === 'miss').length - unrelated;
    expect(near).toBeGreaterThan(unrelated);
    // Ids say their split: pc_ calibrates, ph_ is held out.
    expect(calibration.every((c) => c.id.startsWith('pc_'))).toBe(true);
    expect(heldOut.every((c) => c.id.startsWith('ph_'))).toBe(true);
  });

  it('REQ-526: a bad line is refused with its line number, and only a paraphrase may be a hit', () => {
    const good: ParaphraseCase = {
      id: 'pc_001',
      group: 'g01',
      label: 'hit',
      kind: 'paraphrase',
      cached: 'a',
      query: 'b',
    };
    const lines = [
      JSON.stringify(good),
      'not json',
      JSON.stringify({ ...good, id: 'pc_002', kind: 'entity_swap' }),
      JSON.stringify({ ...good, id: 'pc_003', query: 'a' }),
      JSON.stringify(good),
    ].join('\n');
    let message = '';
    try {
      parseParaphraseCases(lines, 'set');
    } catch (err) {
      message = err instanceof Error ? err.message : '';
    }
    expect(message.split('\n')).toEqual([
      'bad paraphrase cases:',
      'set:2: not JSON',
      'set:3: only a paraphrase is labelled hit',
      'set:4: query repeats the cached prompt',
      'set:5: duplicate id pc_001',
    ]);
    expect(() => parseParaphraseCases(JSON.stringify({ ...good, kind: 'synonym' }), 'set')).toThrow(
      /^bad paraphrase cases:\nset:1: kind: /,
    );
  });
});
