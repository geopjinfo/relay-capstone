import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  loadSeeds,
  newWorkflowId,
  provisionOrg,
  type ProvisionOrgResult,
} from '@relay/db';
import { catalogPlan, TRIAL_LIMITS_OVERRIDE, TRIAL_PLAN_KEY } from '@relay/engine';
import { showcaseSeeds } from './demo-showcase.js';

/** The demo org's ids on a multi-mode stack (REQ-719); fixed so every run finds the same one. */
export const TRIAL_ORG_ID = 'org_trial';
export const TRIAL_WORKSPACE_ID = 'ws_trial';

export interface TrialOrgOptions {
  /** The owner's login: the api and worker roles can't make orgs or plans. */
  readonly databaseUrl: string;
  readonly orgId?: string;
  readonly workspaceId?: string;
  readonly name?: string;
  /** The folder holding node_catalog.json and seed_workflows.json. */
  readonly packDataDir: URL;
  /** The folder holding `templates/<id>/manifest.json` for the showcases. */
  readonly templatesDir: URL;
  readonly demoGithubUrl?: string;
  readonly log: (message: string) => void;
}

export interface TrialOrgResult extends ProvisionOrgResult {
  /** Seed ids (each the workflow's slug) added now and those already in the workspace. */
  readonly inserted: readonly string[];
  readonly existing: readonly string[];
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The pack's seeds with a fresh webhook secret each: the pack's own are public (REQ-276). */
export function packSeedsWithFreshSecrets(
  seeds: unknown,
  secret: () => string = () => `whsec_${randomBytes(24).toString('base64url')}`,
): { readonly workflows: readonly unknown[] } {
  const list = isRecord(seeds) && Array.isArray(seeds['workflows']) ? seeds['workflows'] : [];
  return {
    workflows: list.map((wf: unknown) => {
      if (!isRecord(wf) || !isRecord(wf['trigger']) || wf['trigger']['type'] !== 'webhook')
        return wf;
      return { ...wf, trigger: { ...wf['trigger'], secret: secret() } };
    }),
  };
}

/**
 * Makes the hosted trial's demo org on a multi-mode stack (REQ-719, D-2195), or finds it: the
 * org, one workspace, the free plan with the trial override, and the demo workflows published in
 * that workspace. Every part is insert-if-absent, so a second run changes nothing, and an
 * operator's later change to the override or a grader's edit to a workflow survives it.
 */
export async function provisionTrialOrg(options: TrialOrgOptions): Promise<TrialOrgResult> {
  const orgId = options.orgId ?? TRIAL_ORG_ID;
  const workspaceId = options.workspaceId ?? TRIAL_WORKSPACE_ID;
  const name = options.name ?? 'Relay demo';
  const pool = createPool(
    {
      connectionString: options.databaseUrl,
      max: 1,
      applicationName: 'relay-trial-org',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    {
      onIdleClientError: (err) => {
        options.log(`idle client failed: ${err.message}`);
      },
    },
  );
  try {
    const db = createDb(pool);
    const made = await provisionOrg(db, {
      orgId,
      workspaceId,
      name,
      planKey: TRIAL_PLAN_KEY,
      limits: catalogPlan(TRIAL_PLAN_KEY).limits,
      limitsOverride: TRIAL_LIMITS_OVERRIDE,
    });
    // Seeds as the workspace's own, with server-picked ids and the seed id as the slug (REQ-705).
    const scope = { workspaceId };
    const uow = createUnitOfWork(db, (ex) => createRepositories(ex, scope), { workspaceId });
    const read = (dir: URL, file: string): unknown =>
      JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
    const catalog = read(options.packDataDir, 'node_catalog.json');
    const pack = await loadSeeds(uow, {
      catalog,
      seeds: packSeedsWithFreshSecrets(read(options.packDataDir, 'seed_workflows.json')),
      newId: () => newWorkflowId(),
    });
    const showcases = await loadSeeds(uow, {
      catalog,
      seeds: showcaseSeeds(options.templatesDir, undefined, options.demoGithubUrl),
      validate: { aiInputGuard: true, secrets: true },
      newId: () => newWorkflowId(),
    });
    return {
      ...made,
      inserted: [...pack.inserted, ...showcases.inserted],
      existing: [...pack.existing, ...showcases.existing],
    };
  } finally {
    await pool.end();
  }
}
