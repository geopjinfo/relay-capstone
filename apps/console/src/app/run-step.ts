import { hrefFor } from './router.js';

/** `#/runs/:id?step=N`: the inspected step, as text in the URL (REQ-245). */
export interface RunSearchText {
  step?: string | undefined;
}

/** A step number from the URL: a positive integer, or null for anything else. */
export function parseStepSeq(text: string | undefined): number | null {
  if (text === undefined || !/^[1-9][0-9]{0,8}$/.test(text)) return null;
  return Number(text);
}

/** The run's address with a step open, or with none. */
export function runStepHref(runId: string, stepSeq: number | null): string {
  const base = hrefFor({ name: 'run', runId });
  return stepSeq === null
    ? base
    : `${base}?${new URLSearchParams({ step: String(stepSeq) }).toString()}`;
}
