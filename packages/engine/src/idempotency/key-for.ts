/** The only place an Idempotency-Key is built (D-004). Never includes the attempt, so retries and resumes reuse it. */
export function keyFor(runId: string, stepSeq: number): string {
  return `${runId}:${String(stepSeq)}`;
}
