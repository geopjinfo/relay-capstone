import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  catalogDigest,
  compile,
  judge,
  PROMPT_VERSION,
  PROMPT_VERSION_QUESTIONS,
  promptTemplate,
  promptVersion,
} from '../../src/index.js';
import { catalog, deps, IDENTITY, ORDER_FLOW, ScriptedAi } from './support.js';

// REQ-328 part two: with questions on, a workflow answer may ask up to three questions about
// choices the description left open; off, the prompt is v1's byte for byte.

const PACK_SYSTEM_PROMPT_SHA256 =
  'f0fb84d751113295669315ec6c4027dad17a0ab0f6d1dc5b7f7bf4a47c824308';
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

const asked = (questions: unknown, explanation = 'Branches on the total.') =>
  JSON.stringify({ kind: 'workflow', explanation, questions, workflow: ORDER_FLOW });
const ctx = (questions: boolean) => ({ catalog, identity: IDENTITY, secrets: [], questions });
const DESCRIPTION = 'When an order arrives, ask a manager about big ones.';

describe('clarifying questions (REQ-328)', () => {
  it('REQ-328: off, the system prompt and version are v1 unchanged; on, they ask for questions under their own version', () => {
    const off = promptTemplate(catalog)[0]?.content ?? '';
    expect(sha(off)).toBe(PACK_SYSTEM_PROMPT_SHA256);
    expect(promptTemplate(catalog, { questions: false })[0]?.content).toBe(off);
    expect(promptVersion()).toBe(PROMPT_VERSION);
    expect(promptVersion({ questions: true })).toBe(PROMPT_VERSION_QUESTIONS);
    expect(PROMPT_VERSION_QUESTIONS).not.toBe(PROMPT_VERSION);

    const on = promptTemplate(catalog, { questions: true })[0]?.content ?? '';
    expect(on).toContain(catalogDigest(catalog));
    expect(on).toMatch(
      /ask about it in questions: at most 3 short questions, or \[\] when nothing is open/,
    );
    expect(on).toContain('"questions": ["<a choice the description left open>"]');
    // Only the question rule and the workflow shape differ.
    const changed = on.split('\n').filter((line) => !off.split('\n').includes(line));
    expect(changed).toHaveLength(2);
  });

  it('REQ-328: asked, up to three questions come back trimmed, and none is an empty list', () => {
    const three = judge(
      asked([' Who approves? ', 'Over what amount?', 'Which channel?']),
      ctx(true),
    );
    expect(three).toMatchObject({
      ok: true,
      candidate: { questions: ['Who approves?', 'Over what amount?', 'Which channel?'] },
    });
    expect(judge(asked([]), ctx(true))).toMatchObject({ ok: true, candidate: { questions: [] } });
    const missing = JSON.stringify({ kind: 'workflow', explanation: 'x', workflow: ORDER_FLOW });
    expect(judge(missing, ctx(true))).toMatchObject({ ok: true, candidate: { questions: [] } });
  });

  it('REQ-328: asked, a malformed list is sent back as invalid_shape at questions', () => {
    for (const bad of [
      'Who approves?',
      ['a', 'b', 'c', 'd'],
      ['ok', ''],
      ['ok', '   '],
      ['ok', 3],
      ['x'.repeat(301)],
    ]) {
      const judged = judge(asked(bad), ctx(true));
      expect(judged.ok).toBe(false);
      if (!judged.ok) {
        expect(judged.issues).toEqual([
          expect.objectContaining({ code: 'invalid_shape', path: 'questions' }),
        ]);
      }
    }
    expect(judge(asked(['x'.repeat(300)]), ctx(true)).ok).toBe(true);
    // The limit is on the trimmed question, the one the response carries.
    expect(judge(asked([` ${'x'.repeat(300)}  `]), ctx(true)).ok).toBe(true);
  });

  it("REQ-328: a bad list is sent back beside the workflow's own issues, so one repair fixes both", () => {
    const broken = JSON.stringify({
      kind: 'workflow',
      explanation: 'x',
      questions: 'Who approves?',
      workflow: { ...ORDER_FLOW, nodes: 'none' },
    });
    const judged = judge(broken, ctx(true));
    expect(judged.ok).toBe(false);
    if (!judged.ok) {
      expect(judged.issues[0]).toMatchObject({ code: 'invalid_shape', path: 'questions' });
      expect(judged.issues.some((i) => i.code === 'invalid_definition')).toBe(true);
    }
  });

  it('REQ-328: unasked, questions in an answer are ignored, even malformed ones', () => {
    expect(judge(asked(['Who approves?']), ctx(false))).toMatchObject({
      ok: true,
      candidate: { questions: [] },
    });
    expect(judge(asked('not a list'), ctx(false))).toMatchObject({
      ok: true,
      candidate: { questions: [] },
    });
  });

  it('REQ-328: a compile with questions on sends the question prompt, repairs a bad list, and returns the questions', async () => {
    const ai = new ScriptedAi([asked(['a', 'b', 'c', 'd']), asked(['Who approves big orders?'])]);
    const result = await compile(DESCRIPTION, { ...deps(ai), questions: true });
    expect(result).toMatchObject({
      kind: 'workflow',
      attempts: 2,
      questions: ['Who approves big orders?'],
    });
    expect(ai.calls[0]?.messages[0]?.content).toContain('ask about it in questions');
    expect(ai.calls[1]?.messages[3]?.content).toContain('invalid_shape at questions');
  });

  it('REQ-328: a compile with questions off sends the v1 prompt and returns none', async () => {
    const ai = new ScriptedAi([asked(['Who approves?'])]);
    const result = await compile(DESCRIPTION, deps(ai));
    expect(result).toMatchObject({ kind: 'workflow', attempts: 1, questions: [] });
    expect(sha(ai.calls[0]?.messages[0]?.content ?? '')).toBe(PACK_SYSTEM_PROMPT_SHA256);
  });
});
