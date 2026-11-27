import { z } from 'zod';
import { DomainError } from '../errors.js';
import { describeIssues } from '../parse-issues.js';
import { parseDefinition, type WorkflowDefinition } from './definition.js';

// The file wraps the list with a _comment key, which isn't part of any definition.
const seedFileSchema = z.object({ workflows: z.array(z.unknown()).min(1) });

function invalid(message: string, options?: ErrorOptions): DomainError {
  return new DomainError('seed_invalid', `seed workflows: ${message}`, options);
}

function labelOf(raw: unknown, index: number): string {
  const id = typeof raw === 'object' && raw !== null && 'id' in raw ? raw.id : undefined;
  return typeof id === 'string' ? id : `#${String(index)}`;
}

/**
 * Parses the pack's seed_workflows.json into definitions, unchanged and in file order.
 * Publish validation is the caller's next step; this checks shape and unique ids only.
 */
export function loadSeedWorkflows(raw: unknown): readonly WorkflowDefinition[] {
  const file = seedFileSchema.safeParse(raw);
  if (!file.success)
    throw invalid('expected an object with a non-empty workflows array', { cause: file.error });

  const ids = new Set<string>();
  const seeds = file.data.workflows.map((entry, index) => {
    const result = parseDefinition(entry);
    if (!result.ok) throw invalid(`${labelOf(entry, index)}: ${describeIssues(result.issues)}`);
    if (ids.has(result.definition.id)) throw invalid(`duplicate seed id ${result.definition.id}`);
    ids.add(result.definition.id);
    return result.definition;
  });
  return Object.freeze(seeds);
}
