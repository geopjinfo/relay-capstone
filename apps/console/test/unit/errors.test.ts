import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { claimProblems, VERBS } from '../../src/copy/copy.js';
import { explainRunError, RUN_ERRORS } from '../../src/copy/errors.js';

const engineTypes = fileURLToPath(
  new URL('../../../../packages/engine/src/types.ts', import.meta.url),
);

/** The `StepErrorCode` union, read from the engine so a new code can't miss its entry. */
function engineCodes(): string[] {
  const text = readFileSync(engineTypes, 'utf8');
  const union = /export type StepErrorCode =([\s\S]*?);/.exec(text)?.[1] ?? '';
  return [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1] ?? '');
}

const cancelReasons = fileURLToPath(
  new URL('../../../../packages/db/src/schema/tables.ts', import.meta.url),
);

/** The limit cancels the api records as run errors (`CANCEL_REASONS`, REQ-234). */
function limitCodes(): string[] {
  const text = readFileSync(cancelReasons, 'utf8');
  const list = /export const CANCEL_REASONS = \[([^\]]*)\]/.exec(text)?.[1] ?? '';
  return [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1] ?? '');
}

// Run endings the api writes rather than a step: a rejected approval and a cancel.
const API_RUN_CODES = ['approval_rejected', 'cancelled'];

describe('error catalogue (REQ-308)', () => {
  it('REQ-308: every code a run or step can end with has an entry', () => {
    expect(limitCodes()).toEqual(['run_timeout', 'queue_ttl_expired']);
    const codes = [...engineCodes(), ...limitCodes(), ...API_RUN_CODES];
    expect(codes.length).toBeGreaterThan(15);
    expect(Object.keys(RUN_ERRORS).sort()).toEqual([...new Set(codes)].sort());
  });

  it('REQ-308: each entry says what happened, what is safe, what to do and one action', () => {
    for (const [code, entry] of Object.entries(RUN_ERRORS)) {
      for (const text of [entry.title, entry.safe, entry.next]) {
        expect(text, code).toMatch(/^[A-Z].*\.$/);
        expect(claimProblems(text), `${code}: ${text}`).toEqual([]);
      }
      expect(['step', 'workflow', 'none'], code).toContain(entry.action);
      // The plain words come first; the code itself only shows under Technical details.
      if (code.includes('_')) expect(entry.title, code).not.toContain(code);
    }
  });

  it('REQ-308: no entry offers to retry a step', () => {
    const words = [
      ...Object.values(RUN_ERRORS).flatMap((e) => [e.title, e.safe, e.next]),
      ...Object.values(VERBS),
    ];
    for (const text of words) expect(text).not.toMatch(/retry (this |the )?step/i);
  });

  it('REQ-308: an unknown code still explains itself, with its code kept for details', () => {
    const entry = explainRunError('quota_burned');
    expect(entry.title).toBe('The run stopped with an error Relay has no description for.');
    expect(entry.action).toBe('step');
    expect(explainRunError('max_steps_exceeded')).toBe(RUN_ERRORS.max_steps_exceeded);
  });

  it('REQ-308: "once" is only ever claimed as what a service that honours the key does', () => {
    for (const [code, entry] of Object.entries(RUN_ERRORS)) {
      const text = `${entry.title} ${entry.safe} ${entry.next}`;
      for (const m of text.matchAll(/[^.]*\bonce\b[^.]*\./g)) {
        const sentence = m[0];
        if (/once more/.test(sentence)) continue;
        expect(sentence, code).toMatch(/a service that honours the key acted on it at most once/);
      }
      expect(text, code).not.toMatch(/not sent twice|nothing reached|sent once/i);
    }
    // A send that may have landed says so: dropped connections, oversized and malformed answers.
    for (const code of ['upstream_network', 'response_too_large', 'upstream_invalid_response']) {
      expect(RUN_ERRORS[code]?.safe, code).toMatch(/at most once/);
    }
    expect(RUN_ERRORS.cancelled?.safe).toMatch(/mid-send/);
  });

  it('REQ-308: limits, crashes and cancels name what stopped the run', () => {
    expect(RUN_ERRORS.max_steps_exceeded?.title).toMatch(/step cap/i);
    expect(RUN_ERRORS.run_timeout?.title).toMatch(/time limit/i);
    expect(RUN_ERRORS.queue_ttl_expired?.title).toMatch(/queue/i);
    expect(RUN_ERRORS.max_reclaims_exceeded?.safe).toMatch(/same step key/i);
    expect(RUN_ERRORS.approval_rejected?.action).toBe('none');
    expect(RUN_ERRORS.cancelled?.action).toBe('none');
  });
});
