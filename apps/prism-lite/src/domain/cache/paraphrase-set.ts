import { z } from 'zod';

// The labelled set the semantic cache is judged on (REQ-526). Both files were written and hashed
// before any embedding model or threshold was picked (D-1443), so a choice can't be tuned to them.

/** SHA-256 of `data/cache/calibration.jsonl`: the threshold is picked on this split only. */
export const CALIBRATION_SHA256 =
  'f45dda2d942a36362b984b7a5f3ece72e60954b74cc09a119283b30921999759';

/** SHA-256 of `data/cache/heldout.jsonl`: the published hit and false-hit numbers come from it. */
export const CACHE_HELD_OUT_SHA256 =
  '6f2285c7ee1a38e354accc5311f8c366bab7d3aacc14b2304737e12166c2804f';

/**
 * A paraphrase asks for the same answer, so it should hit. Every other kind should miss: a
 * swapped entity, a changed detail or number, an inverted ask, or an unrelated question.
 */
export const PARAPHRASE_KINDS = [
  'paraphrase',
  'entity_swap',
  'detail_change',
  'number_change',
  'inverted',
  'unrelated',
] as const;

const Case = z
  .strictObject({
    id: z.string().regex(/^p[ch]_\d{3}$/),
    // Cases on one cached prompt share a group, and a group sits in one split only.
    group: z.string().regex(/^g\d{2}$/),
    label: z.enum(['hit', 'miss']),
    kind: z.enum(PARAPHRASE_KINDS),
    cached: z.string().min(1),
    query: z.string().min(1),
  })
  .refine((c) => (c.kind === 'paraphrase') === (c.label === 'hit'), {
    error: 'only a paraphrase is labelled hit',
  })
  .refine((c) => c.cached !== c.query, { error: 'query repeats the cached prompt' });

export type ParaphraseCase = z.infer<typeof Case>;

/** One case per line; every bad line is reported at once, with its line number. */
export function parseParaphraseCases(jsonl: string, source: string): ParaphraseCase[] {
  const problems: string[] = [];
  const cases: ParaphraseCase[] = [];
  const ids = new Set<string>();
  jsonl.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    const at = `${source}:${String(i + 1)}`;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      problems.push(`${at}: not JSON`);
      return;
    }
    const parsed = Case.safeParse(raw);
    if (!parsed.success) {
      problems.push(
        `${at}: ${parsed.error.issues.map((x) => (x.path.length > 0 ? `${x.path.join('.')}: ${x.message}` : x.message)).join(', ')}`,
      );
    } else if (ids.has(parsed.data.id)) {
      problems.push(`${at}: duplicate id ${parsed.data.id}`);
    } else {
      ids.add(parsed.data.id);
      cases.push(parsed.data);
    }
  });
  if (problems.length > 0) throw new Error(`bad paraphrase cases:\n${problems.join('\n')}`);
  return cases;
}
