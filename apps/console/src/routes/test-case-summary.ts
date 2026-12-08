import type { TestCaseFile, TestCaseResult } from '@relay/contract';

export interface ExpectLine {
  readonly term: string;
  readonly detail: string;
}

/**
 * What a saved case checks, in words (REQ-337). A case with no `expect` keeps the old rule
 * (ends succeeded or stopped); with `expect`, only the keys it names count, so no status means
 * any end.
 */
export function expectLines(file: TestCaseFile): ExpectLine[] {
  const expect = file.expect;
  const lines: ExpectLine[] = [
    {
      term: 'Ends',
      detail: expect === undefined ? 'succeeded or stopped' : (expect.status ?? 'any way'),
    },
  ];
  if (expect?.path !== undefined)
    lines.push({
      term: 'Steps that succeed',
      detail: expect.path.length === 0 ? 'none' : expect.path.join(' → '),
    });
  if (expect?.sends !== undefined)
    lines.push({
      term: 'Sends',
      detail: expect.sends.length === 0 ? 'nothing' : expect.sends.join(', '),
    });
  if (expect?.outputs !== undefined) {
    const nodes = Object.keys(expect.outputs);
    if (nodes.length > 0) lines.push({ term: 'Checks the output of', detail: nodes.join(', ') });
  }
  return lines;
}

export const RESULT_LABEL: Readonly<Record<TestCaseResult['status'], string>> = {
  passed: 'Passed',
  failed: 'Failed',
  invalid: 'Couldn’t run',
};

/** "3 passed, 1 failed, 1 couldn't run": zero counts other than passed are left out. */
export function runSummary(results: readonly TestCaseResult[]): string {
  const count = (status: TestCaseResult['status']): number =>
    results.filter((r) => r.status === status).length;
  if (results.length === 0) return 'No test cases to run.';
  const parts = [`${String(count('passed'))} passed`];
  if (count('failed') > 0) parts.push(`${String(count('failed'))} failed`);
  if (count('invalid') > 0) parts.push(`${String(count('invalid'))} couldn’t run`);
  return parts.join(', ');
}
