import { randomUUID } from 'node:crypto';
import {
  definitionSecretNames,
  requiredFeatures,
  SecretsUnavailableError,
  type SecretCipher,
} from '@relay/engine';
import type {
  AuditRepository,
  JobRepository,
  RunRepository,
  SecretRepository,
  TriggerKeyRepository,
  TriggerTarget,
  TriggerType,
  UnitOfWork,
  WorkflowRepository,
} from '@relay/db';
import { SCHEDULER_SOURCE, type AuditSource } from '../lib/audit-source.js';
import { requestDigest } from '../lib/canonical-json.js';
import type { InputChecker } from '../lib/input-check.js';
import { RATE_LIMITED, type RateVerdict } from '../lib/rate-limiter.js';
import { secretEquals } from '../lib/secret-compare.js';
import { verifySignature, type SignedRequest } from '../lib/standard-webhooks.js';
import type { Logger } from '../observability/logger.js';
import { startRunTrace, type RunTrace } from '../observability/tracing.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result, type ServiceFailure } from './result.js';

export interface QueuedRun {
  readonly runId: string;
  /** An Idempotency-Key replay: the run an earlier request with this key and body started. */
  readonly replayed?: boolean;
}

/** How long a trigger Idempotency-Key replays its run; after that the key starts a new one. */
export const TRIGGER_KEY_WINDOW_SECONDS = 24 * 60 * 60;

export interface TriggerService {
  /** `POST /workflows/{id}/trigger`, behind the Bearer check (REQ-006). */
  manual(
    workflowId: string,
    input: Readonly<Record<string, unknown>>,
    log: Logger,
    /**
     * Who started it (REQ-215). A signed-in person is also recorded on the run, for
     * no-self-approval (REQ-214).
     */
    source: AuditSource,
    /** Opt-in Idempotency-Key (REQ-229); the controller passes it only with the flag on. */
    idempotencyKey?: string,
  ): Promise<Result<QueuedRun>>;
  /** `POST /hooks/{id}`: the secret is the only credential (REQ-005, SAD 9a). */
  webhook(
    workflowId: string,
    secret: string | undefined,
    body: Readonly<Record<string, unknown>>,
    log: Logger,
    /** The Standard Webhooks headers and raw body; checked when the trigger names a signing secret (REQ-224). */
    signed?: SignedRequest,
  ): Promise<Result<QueuedRun>>;
  /**
   * One schedule occurrence (REQ-233), inside the scheduler's fire transaction: the serving
   * version, as a manual trigger would run it, with `scheduled_for` recorded. A run that already
   * exists for the occurrence comes back with `replayed: true`.
   */
  scheduledIn(
    repos: TriggerRepositories,
    workflowId: string,
    scheduledFor: Date,
    log: Logger,
  ): Promise<Result<QueuedRun>>;
}

/** How many active versions of a signing secret verify at once: the new one and the old (REQ-224). */
export const SIGNING_VERSIONS = 2;

/** `run_` + a random UUID, so an id never repeats, even after a wipe (SAD 7, 9c). */
export const newRunId = (): string => `run_${randomUUID()}`;

// One message for both, so the hooks route doesn't tell an unknown id from a manual workflow.
const noWebhook = (id: string): ServiceFailure => ({
  code: 'not_found',
  message: `No webhook for workflow ${id}`,
});

/**
 * Checks a webhook request against the definition that would run: the serving version, or the
 * draft when none serves. Secret first, then status (9a).
 */
function checkWebhook(
  wf: TriggerTarget | null,
  workflowId: string,
  secret: string | undefined,
): ServiceFailure | null {
  const trigger = wf?.definition.trigger;
  if (wf === null || trigger?.type !== 'webhook' || trigger.secret === undefined) {
    return noWebhook(workflowId);
  }
  if (secret === undefined || secret === '') {
    return { code: 'webhook_secret_missing', message: 'X-Relay-Secret header is required' };
  }
  // Neither the sent nor the stored value goes into the message (REQ-045).
  if (!secretEquals(secret, trigger.secret)) {
    return { code: 'webhook_secret_invalid', message: 'X-Relay-Secret does not match' };
  }
  return null;
}

/**
 * The definition a run executes. The usage block (REQ-620) is for callers, and the worker never
 * reads it, so it stays out: a worker from before REQ-620 parses the snapshot strictly and
 * would refuse the run during a rolling deploy.
 */
function runSnapshot(def: TriggerTarget['definition']): TriggerTarget['definition'] {
  if (def.usage === undefined) return def;
  const rest = { ...def };
  delete rest.usage;
  return rest;
}

/** Only what a trigger touches, so a unit test can fake it (the full set satisfies it). */
export interface TriggerRepositories {
  readonly workflows: Pick<WorkflowRepository, 'getTriggerTarget'>;
  readonly runs: Pick<RunRepository, 'createQueued'>;
  readonly jobs: Pick<JobRepository, 'enqueue'>;
  /** Needed only for a manual trigger that carries an Idempotency-Key (REQ-229). */
  readonly triggerKeys?: Pick<TriggerKeyRepository, 'claim'>;
  /** Needed only with the secrets store on (REQ-223), to pin the versions a run uses. */
  readonly secrets?: Pick<SecretRepository, 'currentVersions' | 'readKey' | 'activeVersions'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/** Ends the span once the attempt settles, committed or not. */
async function within<T>(trace: RunTrace, fn: (t: RunTrace) => Promise<T>): Promise<T> {
  try {
    return await fn(trace);
  } finally {
    trace.end();
  }
}

export function createTriggerService(deps: {
  readonly uow: UnitOfWork<TriggerRepositories>;
  readonly runId?: () => string;
  /** Opens the run's run.trigger span; with tracing off, a random trace id and no traceparent. */
  readonly runTrace?: (workflowId: string) => RunTrace;
  /** RELAY_SECRETS: pin each referenced secret's current version on the run (REQ-223). */
  readonly secrets?: boolean;
  /** Opens signing secrets (REQ-224); given with RELAY_SECRETS on. */
  readonly cipher?: SecretCipher;
  /** The workspace whose secrets sign its webhooks; required with `cipher`. */
  readonly workspaceId?: string;
  /** Unix seconds, for the signature timestamp; injectable for tests. */
  readonly nowSeconds?: () => number;
  /** RELAY_WORKFLOW_USAGE: check the body against the serving version's input_schema (REQ-622). */
  readonly inputCheck?: InputChecker;
  /** RELAY_EXT_CATALOG: extension node types may run (REQ-623). Off, such a version is refused. */
  readonly extNodes?: boolean;
  /**
   * The per-workflow hook limit (REQ-260), asked only once X-Relay-Secret is right, so only
   * a sender who knows the secret uses it up. Absent: unlimited, as in v1.
   */
  readonly admitWebhook?: (workflowId: string) => Promise<RateVerdict>;
}): TriggerService {
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  /**
   * A signed webhook (REQ-224, D-312): the request must carry a Standard Webhooks signature by
   * one of the two newest active versions of the named secret, within the timestamp tolerance,
   * as well as `X-Relay-Secret`. Returns the verified `webhook-id`, or the refusal. Fails closed:
   * a trigger that names a signing secret is never accepted unsigned, even with the store off.
   */
  async function checkSignature(
    repos: TriggerRepositories,
    name: string,
    signed: SignedRequest | undefined,
    log: Logger,
  ): Promise<Result<string>> {
    if (
      signed === undefined ||
      signed.signature === undefined ||
      signed.id === undefined ||
      signed.timestamp === undefined
    )
      return fail(
        'webhook_signature_missing',
        'webhook-id, webhook-timestamp and webhook-signature are required',
      );
    const { cipher, workspaceId: ws } = deps;
    if (
      deps.secrets !== true ||
      cipher === undefined ||
      ws === undefined ||
      repos.secrets === undefined
    ) {
      log.error({ signing_secret: name }, 'signed webhook while the secrets store is off');
      return fail('secrets_unavailable', 'webhook signing is unavailable');
    }
    const key = await repos.secrets.readKey();
    const versions = await repos.secrets.activeVersions(name, SIGNING_VERSIONS);
    if (key === null || versions.length === 0) {
      log.error({ signing_secret: name }, 'webhook signing secret has no active version');
      return fail('webhook_signature_invalid', 'webhook signature does not verify');
    }
    let values: string[];
    let dataKey: Buffer | null = null;
    try {
      dataKey = await cipher.unwrap(ws, key);
      const k = dataKey;
      values = versions.map((v) =>
        cipher.open(k, { workspaceId: ws, name, version: v.version }, v.ciphertext),
      );
    } catch (err) {
      if (err instanceof SecretsUnavailableError) {
        log.error({ signing_secret: name }, "workspace key can't be unwrapped for webhook signing");
        return fail('secrets_unavailable', 'webhook signing is unavailable; try again later');
      }
      throw err;
    } finally {
      dataKey?.fill(0);
    }
    const checked = verifySignature(signed, values, nowSeconds());
    if (checked.ok) return ok(checked.id);
    if (checked.reason === 'bad_secret')
      log.error(
        { signing_secret: name },
        'webhook signing secret is not a whsec_ key of 24 to 64 bytes',
      );
    return fail(
      'webhook_signature_invalid',
      checked.reason === 'stale'
        ? 'webhook-timestamp is more than 5 minutes from now'
        : 'webhook signature does not verify',
    );
  }
  const runId = deps.runId ?? newRunId;
  const runTrace = deps.runTrace ?? startRunTrace;

  /**
   * The current version of each secret the definition references, read in the trigger's own
   * transaction, so the run keeps using it whatever is put or revoked later (REQ-223, D-311).
   * A name with no active version refuses the trigger: the run could only fail at that step.
   * Null when the store is off or nothing is referenced.
   */
  async function pinSecrets(
    repos: TriggerRepositories,
    definition: TriggerTarget['definition'],
  ): Promise<Result<Readonly<Record<string, number>> | null>> {
    if (deps.secrets !== true) return ok(null);
    const names = definitionSecretNames(definition);
    if (names.length === 0) return ok(null);
    if (repos.secrets === undefined) throw new Error('the secrets repository is not wired');
    const current = await repos.secrets.currentVersions(names);
    const missing = names.filter((n) => !current.has(n));
    if (missing.length > 0) {
      return fail(
        'secret_missing',
        `the workflow references ${missing.join(', ')}, which ${missing.length === 1 ? 'has' : 'have'} no active version`,
      );
    }
    return ok(Object.fromEntries(names.map((n) => [n, current.get(n) ?? 0])));
  }

  /**
   * Inserts the run and its job for a target that passed its checks, in the caller's
   * transaction: the serving version, its secret pins and features (SAD 9a). Manual triggers,
   * hooks and the scheduler (REQ-233) all come here.
   */
  async function queueIn(
    repos: TriggerRepositories,
    wf: TriggerTarget,
    id: string,
    triggerType: TriggerType,
    input: Readonly<Record<string, unknown>>,
    trace: RunTrace,
    log: Logger,
    /** Who started it, for the audit row; a webhook has none and isn't an audited action. */
    extra: { readonly source: AuditSource | null; readonly scheduledFor?: Date },
  ): Promise<Result<QueuedRun>> {
    if (wf.status !== 'published' || wf.version === null) {
      return fail('workflow_not_published', `Workflow ${wf.id} is not published`);
    }
    // The serving version, not the draft a live edit may have stored since (REQ-220).
    const pins = await pinSecrets(repos, wf.definition);
    if (!pins.ok) return pins;
    const created = await repos.runs.createQueued({
      runId: id,
      workflowId: wf.id,
      snapshot: runSnapshot(wf.definition),
      workflowVersion: wf.version,
      triggerType,
      input,
      traceId: trace.traceId,
      traceParent: trace.traceParent,
      ...(pins.value === null ? {} : { secretPins: pins.value }),
      triggeredByUserId: extra.source?.actorType === 'user' ? extra.source.actorId : null,
      ...(extra.scheduledFor === undefined ? {} : { scheduledFor: extra.scheduledFor }),
    });
    if (created.kind === 'not_published') {
      return fail('workflow_not_published', `Workflow ${wf.id} is not published`);
    }
    if (created.kind === 'changed') {
      return fail('workflow_changed', `Workflow ${wf.id} changed while triggering`);
    }
    // Only a scheduled run can collide: this occurrence already has its run (REQ-233).
    if (created.kind === 'duplicate') return ok({ runId: created.runId, replayed: true });
    await repos.jobs.enqueue(id);
    // A replay or a duplicate occurrence started nothing, so only a new run is audited.
    if (extra.source !== null) {
      await recordAudit(repos.audit, extra.source, {
        area: 'runs',
        action: 'triggered',
        targetType: 'run',
        targetId: id,
        summary: {
          workflow_id: wf.id,
          trigger_type: triggerType,
          ...(extra.scheduledFor === undefined
            ? {}
            : { scheduled_for: extra.scheduledFor.toISOString() }),
        },
      });
    }
    log.info(
      {
        workflow_id: wf.id,
        run_id: id,
        trace_id: trace.traceId,
        trigger_type: triggerType,
      },
      'run queued',
    );
    return ok({ runId: id });
  }

  /** One transaction: read the workflow, check it, insert the run and its job (SAD 9a). */
  const attempt = (
    workflowId: string,
    triggerType: TriggerType,
    input: Readonly<Record<string, unknown>>,
    check: (wf: TriggerTarget | null) => ServiceFailure | null,
    log: Logger,
    /** A manual trigger's caller; a webhook has none, and isn't an audited action. */
    source: AuditSource | null,
    idempotencyKey?: string,
    signed?: SignedRequest,
  ): Promise<Result<QueuedRun>> =>
    within(runTrace(workflowId), (trace) =>
      deps.uow.transaction(async (repos) => {
        const wf = await repos.workflows.getTriggerTarget(workflowId);
        const refused = check(wf);
        if (refused !== null) return { ok: false, error: refused };
        if (wf === null) return fail('not_found', `Workflow ${workflowId} not found`);
        // A signed webhook (REQ-224): verified after X-Relay-Secret, before anything is claimed.
        // With dedupe on, its verified webhook-id is the trigger key, so a redelivery replays.
        let key = idempotencyKey;
        const { signing_secret: signingSecret, dedupe } = wf.definition.trigger;
        if (triggerType === 'webhook' && signingSecret !== undefined) {
          const verified = await checkSignature(repos, signingSecret, signed, log);
          if (!verified.ok) return verified;
          if (dedupe === true) key = `webhook-id:${verified.value}`;
        }
        const id = runId();
        // The key is claimed before the run exists, so a concurrent request with the same key
        // waits here until this one commits or rolls back. A failure below rolls the claim back
        // with the transaction, so the key stays free (D-317).
        if (key !== undefined) {
          if (repos.triggerKeys === undefined) throw new Error('trigger keys are not wired');
          const digest = requestDigest(input);
          const claim = await repos.triggerKeys.claim({
            workflowId,
            key,
            requestSha256: digest,
            runId: id,
            windowSeconds: TRIGGER_KEY_WINDOW_SECONDS,
          });
          if (claim.kind === 'existing') {
            if (!claim.requestSha256.equals(digest)) {
              return fail(
                'idempotency_key_reused',
                'Idempotency-Key was already used with a different request body',
              );
            }
            log.info({ workflow_id: workflowId, run_id: claim.runId }, 'trigger replayed');
            return ok({ runId: claim.runId, replayed: true });
          }
        }
        if (wf.status !== 'published' || wf.version === null) {
          return fail('workflow_not_published', `Workflow ${workflowId} is not published`);
        }
        // REQ-623: a version published while the extension catalog was on would wait forever for
        // a worker declaring ext_nodes once it is off, so it is refused before anything is kept.
        if (
          deps.extNodes !== true &&
          requiredFeatures({ snapshot: wf.definition }).includes('ext_nodes')
        ) {
          return fail(
            'node_type_unavailable',
            `Workflow ${workflowId} uses an extension node type, and RELAY_EXT_CATALOG is off`,
          );
        }
        // REQ-622: refuse a body the serving version says it can't use, before any run exists.
        // Inside the transaction, so a claimed Idempotency-Key rolls back with the refusal.
        const inputSchema = wf.definition.usage?.input_schema;
        if (deps.inputCheck !== undefined && inputSchema !== undefined) {
          const problems = deps.inputCheck.check(workflowId, wf.version, inputSchema, input);
          const [first] = problems;
          if (first !== undefined) {
            return fail(
              'input_invalid',
              `${first.path} ${first.message} (input_schema of version ${String(wf.version)})`,
              problems,
            );
          }
        }
        return queueIn(repos, wf, id, triggerType, input, trace, log, { source });
      }),
    );

  /**
   * A publish or edit between our read and the insert makes `changed`; one fresh read settles
   * it, since the next attempt reads the new definition (D-094).
   */
  const trigger = async (...args: Parameters<typeof attempt>): Promise<Result<QueuedRun>> => {
    const first = await attempt(...args);
    if (first.ok || first.error.code !== 'workflow_changed') return first;
    return attempt(...args);
  };

  return {
    scheduledIn: (repos, workflowId, scheduledFor, log) =>
      within(runTrace(workflowId), async (trace) => {
        const wf = await repos.workflows.getTriggerTarget(workflowId);
        if (wf?.definition.trigger.type !== 'schedule') {
          return fail('workflow_not_published', `Workflow ${workflowId} has no serving schedule`);
        }
        // The run sees when it was due, as {{trigger.body.scheduled_for}}.
        const input = { scheduled_for: scheduledFor.toISOString() };
        return queueIn(repos, wf, runId(), 'schedule', input, trace, log, {
          source: SCHEDULER_SOURCE,
          scheduledFor,
        });
      }),
    manual: (workflowId, input, log, source, idempotencyKey) =>
      trigger(workflowId, 'manual', input, () => null, log, source, idempotencyKey),
    webhook: async (workflowId, secret, body, log, signed) => {
      // The limit is asked outside the trigger's transaction, so a request waiting for the
      // limiter's connection never holds one the run insert needs. A short read checks
      // X-Relay-Secret first, and its refusal is the answer: junk costs one read, never the
      // limit or a second transaction. The signature, when there is one, is checked later.
      if (deps.admitWebhook !== undefined) {
        const read = await deps.uow.transaction(async (repos) => ({
          ok: true,
          target: await repos.workflows.getTriggerTarget(workflowId),
        }));
        const refused = checkWebhook(read.target, workflowId, secret);
        if (refused !== null) return { ok: false, error: refused };
        const verdict = await deps.admitWebhook(workflowId);
        if (!verdict.allowed) {
          return {
            ok: false,
            error: { ...RATE_LIMITED, retryAfterSeconds: verdict.retryAfterSeconds },
          };
        }
      }
      return trigger(
        workflowId,
        'webhook',
        body,
        (wf) => checkWebhook(wf, workflowId, secret),
        log,
        null,
        undefined,
        signed,
      );
    },
  };
}
