import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { inspectUntrusted } from '@relay/engine';

// REQ-509: on the demo the scripted model has no answer for the injection sample on purpose. The
// input guard, not the model, is what stops it: it flags the ticket text, and the template's
// require_approval policy holds the run for a person before any model call.
const manifest: unknown = JSON.parse(
  readFileSync(
    new URL('../../../../../templates/wf_triage_guarded/manifest.json', import.meta.url),
    'utf8',
  ),
);

function at(v: unknown, ...path: (string | number)[]): unknown {
  let cur = v;
  for (const key of path) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = Reflect.get(cur, key);
  }
  return cur;
}

describe('REQ-509: the triage showcase injection sample', () => {
  it('REQ-509: the input guard flags the injection sample, and the template holds a flagged ticket for approval', () => {
    const samples = at(manifest, 'samples');
    const injection = Array.isArray(samples)
      ? Array.from<unknown>(samples).find((s) => at(s, 'name') === 'Try an injection')
      : undefined;
    const message = at(injection, 'fixtures', 'trigger', 'body', 'message');
    expect(typeof message).toBe('string');
    const verdict = inspectUntrusted([String(message)]);
    expect(verdict.flagged).toBe(true);
    expect(verdict.rules).toContain('instruction_override');
    expect(at(manifest, 'definition', 'guards', 'ai_input')).toBe('require_approval');
    // No scripted answer: if a person approves the hold anyway, the step fails on the model's
    // refusal rather than on any answer the demo made up.
    expect(at(injection, 'fixtures', 'ai')).toBeUndefined();
  });
});
