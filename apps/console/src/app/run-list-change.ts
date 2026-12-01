import type { RunSummary } from '@relay/contract';

const plural = (n: number, word: string): string => `${String(n)} ${word}${n === 1 ? '' : 's'}`;

/** "2 new runs. 1 run changed status." for a poll of the first page, or null for no news. */
export function runListChange(
  runs: readonly RunSummary[],
  previous: readonly RunSummary[],
): string | null {
  const before = new Map(previous.map((r) => [r.run_id, r.status]));
  let added = 0;
  let changed = 0;
  for (const run of runs) {
    const was = before.get(run.run_id);
    if (was === undefined) added += 1;
    else if (was !== run.status) changed += 1;
  }
  const parts = [
    added > 0 ? `${plural(added, 'new run')}.` : '',
    changed > 0 ? `${plural(changed, 'run')} changed status.` : '',
  ].filter((p) => p !== '');
  return parts.length === 0 ? null : parts.join(' ');
}
