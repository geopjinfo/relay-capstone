import { z } from 'zod';
import type { LabelledPrompt } from './fit.js';

const Case = z.strictObject({
  id: z.string().regex(/^[a-z]+_\d{3}$/),
  tier: z.enum(['fast', 'smart']),
  // Which trap the case is, so the eval can report short-but-hard and long-but-trivial apart.
  kind: z.enum(['plain', 'short_hard', 'long_trivial']),
  prompt: z.string().min(1),
});

export type RoutingCase = LabelledPrompt & z.infer<typeof Case>;

/** One case per line; every bad line is reported at once, with its line number. */
export function parseRoutingCases(jsonl: string, source: string): RoutingCase[] {
  const problems: string[] = [];
  const cases: RoutingCase[] = [];
  const ids = new Set<string>();
  jsonl.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      problems.push(`${source}:${String(i + 1)}: not JSON`);
      return;
    }
    const parsed = Case.safeParse(raw);
    if (!parsed.success) {
      problems.push(
        `${source}:${String(i + 1)}: ${parsed.error.issues.map((x) => x.path.join('.') || x.message).join(', ')}`,
      );
    } else if (ids.has(parsed.data.id)) {
      problems.push(`${source}:${String(i + 1)}: duplicate id ${parsed.data.id}`);
    } else {
      ids.add(parsed.data.id);
      cases.push(parsed.data);
    }
  });
  if (problems.length > 0) throw new Error(`bad routing cases:\n${problems.join('\n')}`);
  return cases;
}
