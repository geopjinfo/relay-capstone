import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseRoutingCases } from '../../src/domain/router/dataset.js';
import { extractFeatures, promptText } from '../../src/domain/router/features.js';
import { fitRouter, type RouterWeights } from '../../src/domain/router/fit.js';
import { routeAuto, scorePrompt } from '../../src/domain/router/router.js';
import { ROUTER_WEIGHTS } from '../../src/domain/router/weights.js';

const TRAIN_PATH = 'data/routing/train.jsonl';
const trainText = readFileSync(new URL(`../../${TRAIN_PATH}`, import.meta.url), 'utf8').replace(
  /\r\n/g,
  '\n',
);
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

  it('REQ-527: a multi-turn chat is routed on its latest user turn', () => {
    const msgs = [
      { role: 'user', content: EASY },
      { role: 'assistant', content: 'Canberra.' },
      { role: 'user', content: HARD },
    ];
    expect(promptText(msgs)).toBe(HARD);
    expect(routeAuto(msgs).alias).toBe('smart');
    expect(routeAuto([{ role: 'system', content: HARD }]).alias).toBe('fast');
  });

  it('REQ-527: an ask ending in a colon, or after a greeting, is still read as the ask', () => {
    expect(scorePrompt(`Sort these lines alphabetically:\n${PASTE}`).alias).toBe('fast');
    expect(extractFeatures(`Hi there,\n\n${HARD}`)).toEqual(extractFeatures(HARD));
    expect(scorePrompt(`Fix the typos!\n\n${PASTE}`).alias).toBe('fast');
  });

  it('REQ-527: a hostile prompt at the body limit scores in well under a second', () => {
    const mib = 1_048_576;
    for (const unit of ['why ', '{ ', ' \n', 'a:\n', 'Hi,\n\n', 'prove(']) {
      const started = performance.now();
      scorePrompt(unit.repeat(Math.ceil(mib / unit.length)));
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });

  it('REQ-527: the shown score never rounds across the threshold', () => {
    const F = ROUTER_WEIGHTS.features;
    const off = <T extends object>(p: T): T => ({ ...p, weight: 0 });
    const flat = (bias: number): RouterWeights => ({
      ...ROUTER_WEIGHTS,
      bias,
      features: {
        length: off(F.length),
        instruction_length: off(F.instruction_length),
        payload_share: off(F.payload_share),
        reasoning_terms: off(F.reasoning_terms),
        trivial_terms: off(F.trivial_terms),
        code: off(F.code),
        math: off(F.math),
        constraints: off(F.constraints),
        questions: off(F.questions),
      },
    });
    const logit = (p: number): number => Math.log(p / (1 - p));
    expect(scorePrompt(EASY, flat(logit(0.4996))).reason).toMatch(/^fast score=0\.49 /);
    expect(scorePrompt(EASY, flat(logit(0.5))).reason).toMatch(/^smart score=0\.50 /);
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
