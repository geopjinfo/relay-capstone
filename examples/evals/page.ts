import type { PublishedRun } from './run-file.js';

// The page under docs/evals/ for one published run (REQ-550). Generated, never edited by hand:
// the page lint compares each page with what this renders from its run file.

/** The record fields a page must carry, as the labels of its record table. */
export const PAGE_FIELDS = [
  'Model',
  'Base URL',
  'Provider pin',
  'Reasoning effort',
  'Temperature',
  'Date',
  'Commit',
  'Release',
  'Prompt hashes',
  'Dataset sha256',
  'Held-out sha256',
  'Repeats',
  'Cost (USD)',
  'Misses',
] as const;

const SUITE_TITLES = {
  trustdesk: 'TrustDesk support triage',
  nl: 'NL workflow compiler',
} as const;
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const show = (v: number | null): string => (v === null ? 'n/a' : String(v));

export function pageFile(run: PublishedRun): string {
  return `${run.id}.md`;
}

export function renderPage(run: PublishedRun): string {
  const missCount = run.misses.length;
  const record: [string, string][] = [
    ['Model', `\`${run.model.slug}\``],
    ['Base URL', run.model.base_url],
    [
      'Provider pin',
      run.model.routing === null ? 'none (direct)' : `\`${JSON.stringify(run.model.routing)}\``,
    ],
    ['Reasoning effort', run.model.reasoning_effort ?? 'not sent'],
    ['Temperature', String(run.model.temperature)],
    ['Date', run.date],
    ['Commit', `\`${run.commit}\``],
    ['Release', run.release],
    ['Prompt hashes', run.prompts.map((p) => `${p.name} \`${p.sha256}\``).join('<br>')],
    ['Dataset sha256', `\`${run.dataset_sha256}\``],
    ['Held-out sha256', `\`${run.held_out_sha256}\``],
    ['Repeats', `${String(run.repeats.length)} (${run.repeats.map((r) => r.date).join(', ')})`],
    ['Cost (USD)', run.cost_usd.toFixed(2)],
    ['Misses', `${String(missCount)} (listed below)`],
  ];
  const names = Object.keys(run.repeats[0]?.metrics ?? {});
  const lines = [
    `<!-- doc: vetted ${run.date} -->`,
    `<!-- Generated from docs/evals/runs/${run.id}.json by pnpm eval:publish. Do not edit. -->`,
    `# ${SUITE_TITLES[run.suite]} on ${run.model.slug}, ${run.date}`,
    '',
    '## Record',
    '',
    '| Field | Value |',
    '|---|---|',
    ...record.map(([k, v]) => `| ${k} | ${cell(v)} |`),
    '',
    '## Results per repeat',
    '',
    `| Metric | ${run.repeats.map((_, i) => `Repeat ${String(i + 1)}`).join(' | ')} |`,
    `|---|${run.repeats.map(() => '---|').join('')}`,
    ...names.map(
      (n) => `| ${n} | ${run.repeats.map((r) => show(r.metrics[n] ?? null)).join(' | ')} |`,
    ),
    `| models returned | ${run.repeats.map((r) => cell(r.models_returned.join(', '))).join(' | ')} |`,
    `| prompt versions | ${run.repeats.map((r) => cell(r.prompt_versions.join(', '))).join(' | ')} |`,
    '',
    '## Misses',
    '',
    ...(missCount === 0
      ? ['None in any repeat.']
      : [
          '| Case | Kind | Repeats | Detail |',
          '|---|---|---|---|',
          ...run.misses.map(
            (m) => `| ${cell(m.case)} | ${m.kind} | ${m.repeats.join(', ')} | ${cell(m.detail)} |`,
          ),
        ]),
    '',
  ];
  return lines.join('\n');
}

/** Record fields a page leaves out or leaves empty. */
export function missingPageFields(page: string): string[] {
  return PAGE_FIELDS.filter((f) => {
    const row = page.split('\n').find((l) => l.startsWith(`| ${f} |`));
    const value = row
      ?.slice(`| ${f} |`.length)
      .replace(/\|\s*$/, '')
      .trim();
    return value === undefined || value === '';
  });
}
