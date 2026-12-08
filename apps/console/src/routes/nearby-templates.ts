import type { TemplateSummary } from '@relay/contract';

// Words that say nothing about which template fits.
const STOP = new Set([
  'a',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'by',
  'each',
  'every',
  'for',
  'from',
  'get',
  'have',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'me',
  'my',
  'new',
  'not',
  'of',
  'on',
  'one',
  'or',
  'our',
  'should',
  'so',
  'that',
  'the',
  'then',
  'this',
  'to',
  'us',
  'use',
  'via',
  'we',
  'when',
  'will',
  'with',
  'workflow',
  'you',
  'your',
]);

/** The words of a text that could match a template, lower case, a plain plural folded. */
export function wordsOf(text: string): Set<string> {
  const words = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOP.has(raw)) continue;
    words.add(raw.length > 4 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw);
  }
  return words;
}

/**
 * Templates that share the most words with a refused description and what it was missing,
 * best first, ties by name (REQ-328). Templates with no word in common are left out.
 */
export function nearbyTemplates(
  description: string,
  missing: readonly string[],
  templates: readonly TemplateSummary[],
  limit = 3,
): TemplateSummary[] {
  const wanted = wordsOf(`${description} ${missing.join(' ')}`);
  return templates
    .map((t) => {
      const words = wordsOf(
        [t.name, t.description ?? '', t.why ?? '', t.step_types.join(' ')].join(' '),
      );
      let score = 0;
      for (const w of wanted) if (words.has(w)) score += 1;
      return { t, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name))
    .slice(0, limit)
    .map(({ t }) => t);
}
