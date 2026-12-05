import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseRoutingCases } from '../../src/domain/router/dataset.js';
import { extractFeatures, promptText } from '../../src/domain/router/features.js';
import { fitRouter } from '../../src/domain/router/fit.js';
import { routeAuto, scorePrompt } from '../../src/domain/router/router.js';
import { ROUTER_WEIGHTS } from '../../src/domain/router/weights.js';

const TRAIN_PATH = 'data/routing/train.jsonl';
const trainText = readFileSync(new URL(`../../${TRAIN_PATH}`, import.meta.url), 'utf8');
const train = parseRoutingCases(trainText, TRAIN_PATH);

const HARD = 'Explain why two-phase commit blocks when the coordinator fails.';
const EASY = 'What is the capital of Australia?';
const PASTE = Array.from(
  { length: 30 },
  (_, i) => `Line ${String(i)}: the weekly budget review notes.`,
).join('\n');
const LONG_TRIVIAL = `Sort these lines alphabetically.\n\n${PASTE}`;

describe('REQ-527: auto router', () => {
  it('REQ-527: the checked-in weights are exactly what fitting the training set gives', () => {
    const sha = createHash('sha256').update(trainText).digest('hex').slice(0, 16);
    expect(fitRouter(train, `${TRAIN_PATH} sha256:${sha}`)).toEqual(ROUTER_WEIGHTS);
  });

  it('REQ-527: the training set holds both tiers and both brief traps', () => {
    const kinds = new Set(train.map((c) => `${c.tier}/${c.kind}`));
    expect([...kinds].sort()).toEqual([
      'fast/long_trivial',
      'fast/plain',
      'smart/plain',
      'smart/short_hard',
    ]);
  });

  it('REQ-527: a short hard prompt goes to smart and a short lookup to fast', () => {
    expect(scorePrompt(HARD).alias).toBe('smart');
    expect(scorePrompt(EASY).alias).toBe('fast');
  });

  it('REQ-527: a long paste under a one-line mechanical ask goes to fast', () => {
    expect(LONG_TRIVIAL.length).toBeGreaterThan(1_000);
    expect(scorePrompt(LONG_TRIVIAL).alias).toBe('fast');
  });

  it('REQ-527: words in pasted material are not read as the ask', () => {
    const f = extractFeatures(
      `Explain why this deadlocks.\n\nSort, translate, count and list these.`,
    );
    expect(f.trivial_terms).toBe(0);
    expect(f.payload_share).toBeGreaterThan(0);
    expect(extractFeatures(EASY).payload_share).toBe(0);
  });

  it('REQ-527: the same prompt always gets the same decision', () => {
    expect(scorePrompt(HARD)).toEqual(scorePrompt(HARD));
  });

  it('REQ-527: the reason is header-safe and names the alias, score and features', () => {
    for (const text of [HARD, EASY, LONG_TRIVIAL, '']) {
      const d = scorePrompt(text);
      expect(d.reason).toMatch(
        /^(fast|smart) score=[01]\.\d\d drivers=(none|[a-z_]+:(high|low)(,[a-z_]+:(high|low))?)$/,
      );
      expect(d.reason.startsWith(d.alias)).toBe(true);
      expect(d.reason).not.toMatch(/[^\x20-\x7e]/);
    }
  });

  it('REQ-527: only the user turns are classified, not the system prompt', () => {
    const msgs = [
      { role: 'system', content: 'Prove and derive everything with a design and its trade-offs.' },
      { role: 'user', content: EASY },
    ];
    expect(promptText(msgs)).toBe(EASY);
    expect(routeAuto(msgs).alias).toBe('fast');
  });

  it('REQ-527: a bad training line is reported with its line number, all at once', () => {
    const bad = [
      '{"id":"rt_001","tier":"fast","kind":"plain","prompt":"a"}',
      'not json',
      '{"id":"rt_001","tier":"fast","kind":"plain","prompt":"b"}',
      '{"id":"rt_003","tier":"medium","kind":"plain","prompt":"c"}',
    ].join('\n');
    expect(() => parseRoutingCases(bad, 'x.jsonl')).toThrow(
      /x\.jsonl:2: not JSON\nx\.jsonl:3: duplicate id rt_001\nx\.jsonl:4: tier/,
    );
  });
});
