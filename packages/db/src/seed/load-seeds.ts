import {
  loadCatalog,
  loadSeedWorkflows,
  validateDefinition,
  type ValidateOptions,
} from '@relay/engine';
import type { UnitOfWork } from '../datasource/unit-of-work.js';
import type { Repositories } from '../repositories/repositories.js';

export interface SeedInput {
  /** Parsed `pack/data/node_catalog.json`; the caller reads the file. */
  readonly catalog: unknown;
  /** Parsed `pack/data/seed_workflows.json`. */
  readonly seeds: unknown;
  /** The features publish allows for these seeds; none by default, as for the pack's (REQ-509). */
  readonly validate?: ValidateOptions;
  /**
   * Multi mode (REQ-719): each seed gets a fresh id from this and keeps its own id as the slug,
   * so a seed present in the workspace is found by slug and another tenant's ids never collide.
   */
  readonly newId?: () => string;
}

export interface SeedResult {
  readonly inserted: readonly string[];
  /** Ids already present; never overwritten, so an edit made through the API survives. */
  readonly existing: readonly string[];
}

export class SeedError extends Error {
  override readonly name = 'SeedError';
  constructor(
    readonly workflowId: string,
    readonly codes: readonly string[],
  ) {
    super(`seed ${workflowId} fails publish validation: ${codes.join(', ')}`);
  }
}

/**
 * Publishes the pack's seeds with their original ids, inserting only ids that don't exist yet,
 * all in one transaction (D-026). Every seed must pass publish validation first.
 */
export async function loadSeeds(
  uow: UnitOfWork<Repositories>,
  input: SeedInput,
): Promise<SeedResult> {
  const catalog = loadCatalog(input.catalog);
  const seeds = loadSeedWorkflows(input.seeds);
  for (const seed of seeds) {
    const result = validateDefinition(seed, catalog, input.validate);
    if (!result.ok)
      throw new SeedError(
        seed.id,
        result.errors.map((e) => e.code),
      );
  }
  const { inserted, existing } = await uow.transaction(async (repos) => {
    const inserted: string[] = [];
    const existing: string[] = [];
    for (const seed of seeds) {
      const added =
        input.newId === undefined
          ? await repos.workflows.insertPublishedIfAbsent(seed)
          : await repos.workflows.insertPublishedIfAbsent({ ...seed, id: input.newId() }, seed.id);
      if (added) inserted.push(seed.id);
      else existing.push(seed.id);
    }
    return { ok: true, inserted, existing };
  });
  return { inserted, existing };
}
