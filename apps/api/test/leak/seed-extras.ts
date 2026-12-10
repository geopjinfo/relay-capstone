import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import type { TenantSeed } from '../../../../test/harness/two-tenant.js';

/** Tenant B's rows beyond the two-tenant fixture, one of each kind a leak probe names (REQ-760). */
export interface LeakExtras {
  readonly sampleId: string;
  readonly captureId: string;
  readonly testCase: string;
  readonly commentThreadId: string;
  readonly knowledgeBase: string;
  readonly kbDocumentId: string;
  readonly evalSuite: string;
  readonly evalRunId: string;
  readonly spendAnomalyId: string;
  readonly bulkActionId: string;
  readonly acceptanceId: string;
  readonly workspaceTemplateId: string;
  readonly projectId: string;
  readonly prompt: string;
  readonly bindingTenant: string;
  readonly reviewId: string;
  readonly waitpointId: string;
  readonly slackTeamId: string;
  readonly slackUserId: string;
  readonly teamsTenantId: string;
  readonly aadObjectId: string;
  readonly integration: string;
  readonly operationId: string;
  readonly webhookId: string;
  readonly deliveryId: string;
  /** B's org and workspace addresses, which the org routes name (REQ-730). */
  readonly orgSlug: string;
  readonly workspaceSlug: string;
  /** A domain B's org has proved, with B's own SSO provider (REQ-736). */
  readonly ssoDomain: string;
  /** An open invite into B's org (REQ-732). */
  readonly inviteId: string;
  /** An active support-access grant of B's org (REQ-781). */
  readonly supportGrantId: string;
  /** Values B stores under the global setting keys (through the api, so they have a history). */
  readonly settingValue: number;
  readonly orgSettingValue: number;
}

/** The fixture's tenant with its extra rows: everything a probe can name. */
export type LeakTenant = TenantSeed & LeakExtras;

type IdKey = Exclude<keyof LeakExtras, 'settingValue' | 'orgSettingValue'>;

const ID_KEYS: readonly IdKey[] = [
  'sampleId',
  'captureId',
  'testCase',
  'commentThreadId',
  'knowledgeBase',
  'kbDocumentId',
  'evalSuite',
  'evalRunId',
  'spendAnomalyId',
  'bulkActionId',
  'acceptanceId',
  'workspaceTemplateId',
  'projectId',
  'prompt',
  'bindingTenant',
  'reviewId',
  'waitpointId',
  'slackTeamId',
  'slackUserId',
  'teamsTenantId',
  'aadObjectId',
  'integration',
  'operationId',
  'webhookId',
  'deliveryId',
  'orgSlug',
  'workspaceSlug',
  'ssoDomain',
  'inviteId',
  'supportGrantId',
];

/** The ids and names of B's extra rows, without the fixture's. */
export function extraIds(t: LeakTenant): string[] {
  return ID_KEYS.map((k) => t[k]);
}

/** Setting keys are global names; each workspace and org keeps its own value under them. */
export const SETTING_KEY = 'hook_workflow';
export const ORG_SETTING_KEY = 'hook_ip';

const MANIFEST = '../../../../templates/wf_runaway/manifest.json';
const hex = (bytes: number): string => randomBytes(bytes).toString('hex');
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Seeds a tenant's extra rows through the owner pool, in one transaction, with fresh ids each call. */
export async function seedLeakExtras(
  pool: pg.Pool,
  b: TenantSeed,
  opts: { readonly webhook?: boolean } = {},
): Promise<LeakTenant> {
  const tag = hex(4);
  const x: Omit<LeakExtras, 'kbDocumentId'> = {
    sampleId: `smp_b${tag}`,
    captureId: `cap_${hex(12)}`,
    testCase: `b_case_${tag}`,
    commentThreadId: `cmt_${hex(12)}`,
    knowledgeBase: `b-kb-${tag}`,
    evalSuite: `b-suite-${tag}`,
    evalRunId: `evr_${randomUUID()}`,
    spendAnomalyId: `san_${hex(16)}`,
    bulkActionId: `bulk_b${tag}`,
    orgSlug: `b-org-${tag}`,
    workspaceSlug: `b-ws-${tag}`,
    ssoDomain: `b-${tag}.example`,
    inviteId: `inv_b${hex(12)}`,
    supportGrantId: `sgr_b${tag}`,
    acceptanceId: `acc_b${tag}`,
    workspaceTemplateId: `b-template-${tag}`,
    projectId: `prj_b${tag}`,
    prompt: `b-prompt-${tag}`,
    bindingTenant: `b-tenant-${tag}`,
    reviewId: `rev_b${tag}`,
    waitpointId: `wpt_b${tag}`,
    slackTeamId: `TB${tag.toUpperCase()}`,
    slackUserId: `UB${tag.toUpperCase()}`,
    teamsTenantId: randomUUID(),
    aadObjectId: randomUUID(),
    integration: `BApi${tag}`,
    operationId: `b_op_${tag}`,
    webhookId: `whk_${hex(12)}`,
    deliveryId: `msg_${hex(12)}`,
    settingValue: 987_123,
    orgSettingValue: 987_124,
  };
  const ws = b.workspaceId;
  // A checked-in template's manifest, so B's saved template parses as a real one would.
  const manifest = JSON.stringify({
    ...JSON.parse(readFileSync(new URL(MANIFEST, import.meta.url), 'utf8')),
    id: x.workspaceTemplateId,
  });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const q = (sql: string, params: unknown[]) => c.query(sql, [ws, ...params]);
    await q(
      `INSERT INTO workflow_samples (workspace_id, workflow_id, id, kind, name, data, expires_at)
       VALUES ($1, $2, $3, 'trigger', 'b sample', '{}', now() + interval '1 day')`,
      [b.workflowId, x.sampleId],
    );
    await q(
      `INSERT INTO sample_captures (workspace_id, workflow_id, id, token_hash, name, expires_at)
       VALUES ($1, $2, $3, $4, 'b capture', now() + interval '1 day')`,
      [b.workflowId, x.captureId, randomBytes(32)],
    );
    await q(
      `INSERT INTO workflow_test_cases (workspace_id, workflow_id, name, body)
       VALUES ($1, $2, $3, '{}')`,
      [b.workflowId, x.testCase],
    );
    await q(
      `INSERT INTO workflow_comments (workspace_id, workflow_id, id, node_id, body, author, author_label)
       VALUES ($1, $2, $3, 'gate', 'b comment', $4, 'B')`,
      [b.workflowId, x.commentThreadId, b.userId],
    );
    await q(
      `INSERT INTO knowledge_bases (workspace_id, name, embedding_model, created_by)
       VALUES ($1, $2, 'mock-embed', 'b')`,
      [x.knowledgeBase],
    );
    const doc = await q(
      `INSERT INTO kb_documents (workspace_id, kb_name, title, bytes, chunk_count, created_by)
       VALUES ($1, $2, 'b doc', 1, 1, 'b') RETURNING id::text AS id`,
      [x.knowledgeBase],
    );
    const docRow: unknown = doc.rows[0];
    if (typeof docRow !== 'object' || docRow === null || !('id' in docRow)) {
      throw new Error('kb_documents insert returned no id');
    }
    const kbDocumentId = String(docRow.id);
    await q(
      `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, model, cases, created_by)
       VALUES ($1, $2, 1, 'b prompt', $3, 'mock', $4, 'b')`,
      [
        x.evalSuite,
        JSON.stringify({
          type: 'object',
          properties: { label: { type: 'string', enum: ['a'] } },
          required: ['label'],
        }),
        JSON.stringify([{ id: 'c1', input: {}, expected: { label: 'a' } }]),
      ],
    );
    await q(
      `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, model, cases_total, created_by)
       VALUES ($2, $1, $3, 1, 'mock', 1, 'b')`,
      [x.evalRunId, x.evalSuite],
    );
    await q(
      `INSERT INTO eval_schedules (workspace_id, suite_name, cron, created_by)
       VALUES ($1, $2, '0 3 * * *', 'b')`,
      [x.evalSuite],
    );
    await q(
      `INSERT INTO ai_spend_anomalies (id, workspace_id, subject_kind, subject, day, metric,
         value_micros, median_micros, score, driver, factors)
       VALUES ($2, $1, 'workflow', $3, current_date, 'daily_spend', 2, 1, 2, 'unclear', '{}')`,
      [x.spendAnomalyId, b.workflowId],
    );
    // Finished, since a running one would hold back the workspace's next bulk action.
    await q(
      `INSERT INTO bulk_actions (id, workspace_id, action, filter, status, total, actor_type, channel, finished_at)
       VALUES ($2, $1, 'cancel', '{}', 'done', 1, 'system', 'system', now())`,
      [x.bulkActionId],
    );
    await q(
      `INSERT INTO security_acceptances (id, workspace_id, code, subject, reason, accepted_by)
       VALUES ($2, $1, 'demo_token_accepted', 'b subject', 'b reason', 'b')`,
      [x.acceptanceId],
    );
    await q(
      `INSERT INTO workspace_templates (workspace_id, id, name, manifest, manifest_sha256, source_workflow_id, created_by)
       VALUES ($1, $2, 'b template', $3, $4, $5, 'b')`,
      [x.workspaceTemplateId, manifest, sha(manifest), b.workflowId],
    );
    await q(`INSERT INTO projects (id, workspace_id, name) VALUES ($2, $1, 'b project')`, [
      x.projectId,
    ]);
    await q(
      `INSERT INTO project_grants (workspace_id, project_id, user_id, role, created_by)
       VALUES ($1, $2, $3, 'viewer', $3)`,
      [x.projectId, b.userId],
    );
    await q(
      `INSERT INTO prompts (workspace_id, name, version, hash, body, created_by)
       VALUES ($1, $2, 1, $3, 'b prompt body', 'b')`,
      [x.prompt, sha(x.prompt)],
    );
    await q(
      `INSERT INTO workflow_secret_bindings (workspace_id, workflow_id, tenant, name, bound_to, updated_by)
       VALUES ($1, $2, $3, 'API_KEY', 'B_KEY', 'b')`,
      [b.workflowId, x.bindingTenant],
    );
    await q(
      `INSERT INTO workflow_reviews (id, workspace_id, workflow_id, definition_sha256, requested_by)
       VALUES ($2, $1, $3, $4, 'b')`,
      [x.reviewId, b.workflowId, sha(x.reviewId)],
    );
    await q(
      `INSERT INTO waitpoints (id, run_id, workspace_id, node_id, step_seq, event_name, match_key, deadline_at)
       VALUES ($2, $3, $1, 'gate', 1, 'b.event', 'b-key', now() + interval '1 day')`,
      [x.waitpointId, b.runId],
    );
    await q(
      `INSERT INTO slack_user_links (workspace_id, slack_team_id, slack_user_id, user_id)
       VALUES ($1, $2, $3, $4)`,
      [x.slackTeamId, x.slackUserId, b.userId],
    );
    await q(
      `INSERT INTO teams_user_links (workspace_id, tenant_id, aad_object_id, user_id)
       VALUES ($1, $2, $3, $4)`,
      [x.teamsTenantId, x.aadObjectId, b.userId],
    );
    // The two rows point at each other, so the FK on integrations waits for the commit.
    await q(`INSERT INTO integrations (workspace_id, name, current_version) VALUES ($1, $2, 1)`, [
      x.integration,
    ]);
    await q(
      `INSERT INTO integration_versions (workspace_id, name, version, openapi, title, api_version,
         servers, spec_sha256, operation_count, skipped, warnings)
       VALUES ($1, $2, 1, '3.1.0', 'B API', '1', '{}', $3, 1, '[]', '[]')`,
      [x.integration, sha(x.integration)],
    );
    await q(
      `INSERT INTO integration_operations (workspace_id, name, version, operation_id, seq, method,
         path, title, params_schema, output_schema, params_check, output_check, def_names)
       VALUES ($1, $2, 1, $3, 0, 'get', '/b', 'B op', '{}', '{}', '{}', '{}', '{}')`,
      [x.integration, x.operationId],
    );
    await q(
      `INSERT INTO integration_marks (workspace_id, name, light, sha256)
       VALUES ($1, $2, '<svg xmlns="http://www.w3.org/2000/svg"/>', $3)`,
      [x.integration, sha(x.integration)],
    );
    // A webhook needs the workspace's data key; a caller without a real one makes it through the api.
    if (opts.webhook !== false) {
      await q(
        `INSERT INTO webhook_endpoints (id, workspace_id, url, event_types, secret_version, secret_ciphertext)
         VALUES ($2, $1, 'https://b.example.com/hook', '{run.succeeded}', 1, '\\x00')`,
        [x.webhookId],
      );
      await q(
        `INSERT INTO webhook_deliveries (id, workspace_id, endpoint_id, event_id, event_type, payload)
         VALUES ($2, $1, $3, '1-0', 'run.succeeded', '{}')`,
        [x.deliveryId, x.webhookId],
      );
    }
    await c.query('UPDATE organizations SET slug = $1 WHERE id = $2', [x.orgSlug, b.orgId]);
    await c.query(
      `INSERT INTO org_invites (id, org_id, email, org_role, expires_at)
       VALUES ($1, $2, 'invited@b.example', 'member', now() + interval '7 days')`,
      [x.inviteId, b.orgId],
    );
    await c.query(
      `INSERT INTO org_domains (org_id, domain, challenge, verified_at) VALUES ($1, $2, $3, now())`,
      [b.orgId, x.ssoDomain, randomBytes(24).toString('base64url')],
    );
    await c.query(
      `INSERT INTO org_sso (org_id, issuer, client_id, client_secret_sealed, client_secret_kek)
       VALUES ($1, 'https://idp.b.example', 'b-client', $2, 'kek_leak')
       ON CONFLICT (org_id) DO NOTHING`,
      [b.orgId, randomBytes(48)],
    );
    await c.query(
      `INSERT INTO support_grants (id, org_id, granted_by, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day')`,
      [x.supportGrantId, b.orgId, b.userId],
    );
    await c.query('UPDATE workspaces SET slug = $1 WHERE id = $2', [
      x.workspaceSlug,
      b.workspaceId,
    ]);
    await c.query('COMMIT');
    return { ...b, ...x, kbDocumentId };
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    c.release();
  }
}
