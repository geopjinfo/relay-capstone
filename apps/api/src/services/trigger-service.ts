import { randomUUID } from 'node:crypto';
import {
  definitionConnectionNames,
  definitionSecretNames,
  FAILURE_TRIGGER,
  SecretsUnavailableError,
  type SecretCipher,
} from '@relay/engine';
import type {
  PlanUsageRepository,
  ApiKeyRepository,
  AuditRepository,
  BillingHoldRepository,
  OrgSuspensionRepository,
  IntakeHoldRepository,
  JobRepository,
  RunRepository,
  ConnectionRepository,
  FailureStep,
  SecretBinding,
  SecretRepository,
  TriggerKeyRepository,
  TriggerTarget,
  TriggerType,
  UnitOfWork,
  WorkflowRepository,
  WorkflowSecretBindingRepository,
} from '@relay/db';
import {
  CHILD_RUN_SOURCE,
  FAILURE_ROUTER_SOURCE,
  SCHEDULER_SOURCE,
  type AuditSource,
} from '../lib/audit-source.js';
import { triggerDigests } from '../lib/canonical-json.js';
import type { InputChecker } from '../lib/input-check.js';
import { RATE_LIMITED, type RateVerdict } from '../lib/rate-limiter.js';
import { secretEquals } from '../lib/secret-compare.js';
import { verifySignature, type SignedRequest } from '../lib/standard-webhooks.js';
import {
  hasVendorHeaders,
  isVendorScheme,
  REQUIRED_HEADER,
  verifyVendorSignature,
} from '../lib/vendor-signatures.js';
import type { Logger } from '../observability/logger.js';
import { startRunTrace, type RunTrace } from '../observability/tracing.js';
import { recordAudit } from './audit.js';
import { undoContext } from '../lib/undo-context.js';
import { fail, ok, type Result, type ServiceFailure } from './result.js';
import {
  orgQueueAdmits,
  planAdmits,
  type PlanRepositories,
  type PlanWarning,
} from './plan-gate.js';
import { jobQueueRules } from '../lib/concurrency-key.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

export interface QueuedRun {
  readonly runId: string;
  /** An Idempotency-Key replay: the run an earlier request with this key and body started. */
  readonly replayed?: boolean;
  /** This run leaves the org at 80% or more of its monthly runs (REQ-752). */
  readonly planWarning?: PlanWarning;
}

/** A failed run, as failure routing hands it to its handler (REQ-238). */
export interface FailedRun {
  readonly runId: string;
  readonly workflowId: string;
  /** The workflow the failed run's version names in `on_failure`. */
  readonly handlerId: string;
  readonly errorCode: string | null;
  readonly nodeId: string | null;
  readonly failedAt: Date;
  /** The failed run's trigger input and the nodes that succeeded, for undo steps (REQ-583). */
  readonly input: Readonly<Record<string, unknown>> | null;
  readonly succeeded: readonly FailureStep[];
}

/** A parked call_workflow step's request (REQ-285), as the child-run router read it. */
export interface ChildCall {
  readonly parentRunId: string;
  readonly stepSeq: number;
  readonly workflowId: string;
  readonly input: Readonly<Record<string, unknown>>;
  /** The child's depth: the parent's plus one. */
  readonly depth: number;
}

/** A re-run (REQ-230): the new run, the run it re-runs, and the version it executes. */
export interface QueuedRerun {
  readonly runId: string;
  readonly rerunOf: string;
  readonly workflowVersion: number;
}

/** What `POST /runs/{id}/rerun` asks for; the route has already required `confirm: true`. */
export interface RerunOptions {
  /** Replaces the original input; omitted, the original input is reused. */
  readonly input?: Readonly<Record<string, unknown>>;
  /** `original`: the version the run executed (D-R); `current`: the serving one. */
  readonly version: 'original' | 'current';
  /** The caller saw that side effects may repeat (REQ-482); recorded in the audit row. */
  readonly acknowledgedRepeats?: boolean;
}

/** Statuses a run never leaves; only these are re-run (REQ-230). */
const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);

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
   * An inbound email posted to the workflow's webhook (REQ-468): the same checks as `webhook`,
   * with the provider's message id as the trigger key, so a retried post replays the first run.
   */
  inboundEmail(
    workflowId: string,
    secret: string | undefined,
    body: Readonly<Record<string, unknown>>,
    log: Logger,
    key: string | undefined,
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
  /**
   * One failed run's handler (REQ-238), inside the failure router's transaction: the handler's
   * serving version, which must have an `on_failure` trigger, with the failed run as input and
   * `failure_of` recorded. A handler run that already exists for it comes back `replayed: true`.
   */
  failureIn(
    repos: FailureTriggerRepositories,
    failed: FailedRun,
    log: Logger,
  ): Promise<Result<QueuedRun>>;
  /**
   * One parked call_workflow step's child (REQ-285), inside the child-run router's transaction:
   * the target's serving version, checked like a manual trigger (input_schema, admission), with
   * the parent recorded. A child that already exists for the step comes back `replayed: true`.
   */
  childIn(
    repos: ChildTriggerRepositories,
    call: ChildCall,
    log: Logger,
  ): Promise<Result<QueuedRun>>;
  /**
   * `POST /runs/{id}/rerun` (REQ-230): a finished run again, as a new run with its own id, so
   * every step key and approval is new and the original never reopens. Same checks as a manual
   * trigger: the workflow must be published, secrets are pinned at their current versions.
   */
  rerun(
    runId: string,
    options: RerunOptions,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<QueuedRerun>>;
  /**
   * One re-run attempt inside the caller's transaction, for bulk re-run (REQ-232): the bulk
   * processor holds its item's lock in the same transaction, so a crash can't start the re-run
   * twice. No retry here: a `workflow_changed` comes back, and the processor tries the item again.
   */
  rerunIn(
    repos: TriggerRepositories,
    runId: string,
    options: RerunOptions & { readonly bulkActionId?: string },
    log: Logger,
    source: AuditSource,
  ): Promise<Result<QueuedRerun>>;
}

/** RELAY_INTAKE_HOLD's cap on a held workflow's waiting runs, and the refusal's Retry-After. */
export interface IntakeHoldGate {
  readonly maxHeldRuns: number;
  readonly retryAfterSeconds: number;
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

function checkManual(wf: TriggerTarget | null): ServiceFailure | null {
  if (wf?.definition.trigger.type !== FAILURE_TRIGGER) return null;
  return { code: 'invalid_request', message: `Workflow ${wf.id} requires failure routing` };
}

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
  // A vendor can't add X-Relay-Secret, so its signature, checked by the caller and never skipped,
  // is the credential instead (REQ-469, D-1540).
  if (trigger.signing_secret !== undefined && isVendorScheme(trigger.signature_scheme)) return null;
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
  if (def.usage === undefined && def.trigger.signature_scheme === undefined) return def;
  const rest = { ...def };
  delete rest.usage;
  // Likewise the signature scheme (REQ-469): only the api reads it, before the run exists.
  if (def.trigger.signature_scheme !== undefined) {
    const trigger = { ...def.trigger };
    delete trigger.signature_scheme;
    rest.trigger = trigger;
  }
  return rest;
}

/** Queue admission's cap and the Retry-After a refusal carries (REQ-261). */
export interface QueueAdmission {
  readonly maxReadyJobs: number;
  readonly retryAfterSeconds: number;
  /** Called once per refusal, for the metric. */
  readonly onRefused?: (triggerType: TriggerType) => void;
}

/** Only what a trigger touches, so a unit test can fake it (the full set satisfies it). */
export interface TriggerRepositories extends PlanRepositories {
  readonly workflows: Pick<WorkflowRepository, 'getTriggerTarget'>;
  /** `load` is needed only for a re-run (REQ-230); the api always wires the full repository. */
  readonly runs: Pick<RunRepository, 'createQueued'> & Partial<Pick<RunRepository, 'load'>>;
  /** `dueReadyUpTo` is needed only with queue admission on (REQ-261). */
  readonly jobs: Pick<JobRepository, 'enqueue'> &
    Partial<Pick<JobRepository, 'dueReadyUpTo' | 'enqueueAtIntake'>>;
  /** Needed only with RELAY_INTAKE_HOLD on (REQ-385). */
  readonly intakeHolds?: Pick<IntakeHoldRepository, 'admission'>;
  /** Needed only for a manual trigger that carries an Idempotency-Key (REQ-229). */
  readonly triggerKeys?: Pick<TriggerKeyRepository, 'claim'>;
  /** Needed only with the secrets store on (REQ-223), to pin the versions a run uses. */
  readonly secrets?: Pick<SecretRepository, 'currentVersions' | 'readKey' | 'activeVersions'>;
  /** Needed only with connections on (REQ-460), to pin the versions a run uses. */
  readonly connections?: Pick<ConnectionRepository, 'currentVersions'>;
  /** Needed only with RELAY_SECRET_BINDINGS on (REQ-384): the calling key's tenant. */
  readonly apiKeys?: Pick<ApiKeyRepository, 'tenantOf'>;
  /** Needed only with RELAY_SECRET_BINDINGS on (REQ-384): each tenant's bindings. */
  readonly secretBindings?: Pick<WorkflowSecretBindingRepository, 'list'>;
  /** Needed only with RELAY_BILLING on (REQ-773). */
  readonly billingHolds?: Pick<BillingHoldRepository, 'readOnlySince'>;
  /** Needed only in multi mode (REQ-780). */
  readonly orgSuspensions?: Pick<OrgSuspensionRepository, 'suspendedSince'>;
  /** The month's runs (REQ-752) and, with `orgQueue` on, the org's waiting runs (REQ-743). */
  readonly planUsage?: Pick<PlanUsageRepository, 'used'> &
    Partial<Pick<PlanUsageRepository, 'queuedUpTo'>>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export type ChildTriggerRepositories = TriggerRepositories & {
  readonly runs: Pick<RunRepository, 'findChildRunId'>;
};

export type FailureTriggerRepositories = TriggerRepositories & {
  readonly runs: Pick<RunRepository, 'findFailureHandlerRunId'>;
};

/** Ends the span once the attempt settles, committed or not. */
async function within<T>(trace: RunTrace, fn: (t: RunTrace) => Promise<T>): Promise<T> {
  try {
    return await fn(trace);
  } finally {
    trace.end();
  }
}

/** A verified signature's trigger key; `anyBody` when the key is the vendor's own event id. */
interface SignedKey {
  readonly key: string;
  readonly anyBody: boolean;
}

/** A vendor signature the limiter's pre-read already verified, and against which trigger. */
interface PreVerified {
  readonly signingSecret: string;
  readonly scheme: string;
  readonly signed: SignedKey;
}

/** A suspended org's refusal (REQ-780), the same for a trigger and a recovery confirm. */
export const orgSuspendedFailure = (since: Date): ServiceFailure => ({
  code: 'forbidden',
  message: `this organization was suspended by the platform operator at ${since.toISOString()}; new runs start again once it is unsuspended`,
});

export function createTriggerService(deps: {
  readonly uow: UnitOfWork<TriggerRepositories>;
  readonly runId?: () => string;
  /** Opens the run's run.trigger span; with tracing off, a random trace id and no traceparent. */
  readonly runTrace?: (workflowId: string) => RunTrace;
  /** RELAY_SECRETS: pin each referenced secret's current version on the run (REQ-223). */
  readonly secrets?: boolean;
  /** RELAY_CONNECTIONS: pin each referenced connection's current version on the run (REQ-460). */
  readonly connections?: boolean;
  /**
   * RELAY_SECRET_BINDINGS (REQ-384): a run started by a tenant's API key sends that tenant's
   * bound secrets. Production only, and only with `secrets` on.
   */
  readonly secretBindings?: boolean;
  /** Opens signing secrets (REQ-224); given with RELAY_SECRETS on. */
  readonly cipher?: SecretCipher;
  /** The workspace whose secrets sign its webhooks; required with `cipher`. */
  readonly workspaceId?: WorkspaceRef;
  /** Unix seconds, for the signature timestamp; injectable for tests. */
  readonly nowSeconds?: () => number;
  /** RELAY_WORKFLOW_USAGE: check the body against the serving version's input_schema (REQ-622). */
  readonly inputCheck?: InputChecker;
  /**
   * The per-workflow hook limit (REQ-260), asked only once the credential is right (X-Relay-Secret,
   * or a vendor's signature), so only a sender who knows the secret uses it up. Absent: unlimited,
   * as in v1.
   */
  readonly admitWebhook?: (workflowId: string) => Promise<RateVerdict>;
  /**
   * Queue admission (REQ-261, D-400): a trigger that would start a run is refused with 503
   * queue_full while `maxReadyJobs` due jobs already wait for a worker. Absent: unbounded, as in v1.
   */
  readonly admission?: QueueAdmission;
  /**
   * RELAY_PRIORITY (REQ-265, D-404): a run whose trigger says `priority: "high"` gets this much
   * queue credit, in ms. Absent: every run's job is queued in arrival order, as in v1.
   */
  readonly priorityOffsetMs?: number;
  /** RELAY_CONCURRENCY_KEYS (REQ-264): a run's job carries its trigger's concurrency key. */
  readonly concurrencyKeys?: boolean;
  /** RELAY_THROTTLE_KEYS (REQ-266): a run's job carries its trigger's throttle. */
  readonly throttleKeys?: boolean;
  /**
   * RELAY_INTAKE_HOLD (REQ-385, D-1699): a held workflow's new runs wait parked, and a caller
   * that can retry is refused with 503 queue_full once `maxHeldRuns` of them wait. Absent: no
   * gate, and the job insert is v1's.
   */
  readonly intakeHold?: IntakeHoldGate;
  /**
   * RELAY_BILLING dunning (REQ-773, D-2076): once an org's payment has failed for `graceDays`,
   * its new runs are refused with 403 until Stripe reports it paid. Absent: never read.
   */
  readonly billingHold?: { readonly graceDays: number };
  /**
   * Multi mode (REQ-780, D-2181): a suspended org's new runs are refused with 403 until the
   * operator unsuspends it. Absent (single mode): never read.
   */
  readonly orgSuspension?: boolean;
  /**
   * Multi mode (REQ-752, D-2183): a new run counts against the org plan's runs per month, read
   * through `plans` and `planUsage`. Absent: never read, as single mode's unlimited plan needs.
   */
  readonly planLimits?: true;
  /**
   * Multi mode (REQ-743, D-2023): a run that a caller can retry is refused with 429
   * org_queue_full and this Retry-After while the org plan's `queued_jobs` runs already wait.
   * Absent: never read.
   */
  readonly orgQueue?: { readonly retryAfterSeconds: number };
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
    scheme: string | undefined,
    signed: SignedRequest | undefined,
    log: Logger,
  ): Promise<Result<SignedKey>> {
    const vendor = isVendorScheme(scheme) ? scheme : null;
    if (vendor === null) {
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
    } else if (signed === undefined || !hasVendorHeaders(vendor, signed.vendor ?? {})) {
      return fail('webhook_signature_missing', `${REQUIRED_HEADER[vendor]} is required`);
    }
    const values = await signingValues(repos, name, log);
    if (!values.ok) return values;
    if (vendor !== null) {
      const checked = verifyVendorSignature(
        vendor,
        signed.vendor ?? {},
        signed.rawBody,
        values.value,
        nowSeconds(),
      );
      if (checked.ok)
        return ok({ key: `${vendor}:${checked.deliveryId}`, anyBody: checked.byEventId });
      return fail(
        'webhook_signature_invalid',
        checked.reason === 'stale'
          ? 'the signed timestamp is more than 5 minutes from now'
          : 'webhook signature does not verify',
      );
    }
    const checked = verifySignature(signed, values.value, nowSeconds());
    if (checked.ok) return ok({ key: `webhook-id:${checked.id}`, anyBody: false });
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

  /**
   * The two newest active versions of a signing secret, opened. Fails closed: a trigger that
   * names a signing secret is never accepted unsigned, even with the store off.
   */
  async function signingValues(
    repos: TriggerRepositories,
    name: string,
    log: Logger,
  ): Promise<Result<string[]>> {
    const { cipher, workspaceId } = deps;
    if (
      deps.secrets !== true ||
      cipher === undefined ||
      workspaceId === undefined ||
      repos.secrets === undefined
    ) {
      log.error({ signing_secret: name }, 'signed webhook while the secrets store is off');
      return fail('secrets_unavailable', 'webhook signing is unavailable');
    }
    // Read now, so each request opens its own workspace's secrets (REQ-711).
    const ws = workspaceOf(workspaceId);
    let key: Awaited<ReturnType<typeof repos.secrets.readKey>>;
    try {
      key = await repos.secrets.readKey();
    } catch (err) {
      // A shredded workspace (REQ-763) has no key to verify with, ever.
      if (!(err instanceof SecretsUnavailableError)) throw err;
      log.error({ signing_secret: name }, 'workspace key is unavailable for webhook signing');
      return fail('secrets_unavailable', 'webhook signing is unavailable');
    }
    const versions = await repos.secrets.activeVersions(name, SIGNING_VERSIONS);
    if (key === null || versions.length === 0) {
      log.error({ signing_secret: name }, 'webhook signing secret has no active version');
      return fail('webhook_signature_invalid', 'webhook signature does not verify');
    }
    let dataKey: Buffer | null = null;
    try {
      dataKey = await cipher.unwrap(ws, key);
      const k = dataKey;
      return ok(
        versions.map((v) =>
          cipher.open(k, { workspaceId: ws, name, version: v.version }, v.ciphertext),
        ),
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
  }
  const runId = deps.runId ?? newRunId;
  const runTrace = deps.runTrace ?? startRunTrace;

  /**
   * The current version of each secret the definition references, read in the trigger's own
   * transaction, so the run keeps using it whatever is put or revoked later (REQ-223, D-311).
   * A name with no active version refuses the trigger: the run could only fail at that step.
   * Null when the store is off or nothing is referenced.
   *
   * A tenant's run (REQ-384, D-1689) pins its bound secret's version under the definition's
   * name, and records which name it bound. A name any tenant binds must be bound for this one
   * too, so a tenant never quietly sends the workspace's shared secret.
   */
  async function pinSecrets(
    repos: TriggerRepositories,
    wf: TriggerTarget,
    tenant: string | null,
  ): Promise<
    Result<{
      readonly pins: Readonly<Record<string, number>> | null;
      readonly binding: SecretBinding | null;
    }>
  > {
    const definition = wf.definition;
    if (deps.secrets !== true && definition.trigger.type !== FAILURE_TRIGGER) {
      return ok({ pins: null, binding: null });
    }
    const names = definitionSecretNames(definition);
    if (names.length === 0) {
      return ok({ pins: null, binding: tenant === null ? null : { tenant, aliases: {} } });
    }
    if (deps.secrets !== true) {
      return fail('secret_missing', 'the workflow references secrets but RELAY_SECRETS is off');
    }
    if (repos.secrets === undefined) throw new Error('the secrets repository is not wired');
    const aliases: Record<string, string> = {};
    if (tenant !== null) {
      if (repos.secretBindings === undefined) throw new Error('secret bindings are not wired');
      const all = await repos.secretBindings.list(wf.id);
      const mine = all.find((t) => t.tenant === tenant)?.bindings ?? {};
      const boundByAny = new Set(all.flatMap((t) => Object.keys(t.bindings)));
      const unbound = names.filter((n) => boundByAny.has(n) && !Object.hasOwn(mine, n));
      if (unbound.length > 0) {
        // The same code as a missing secret: the run could only fail at that step. A new code
        // would change the graded error catalogue.
        return fail(
          'secret_missing',
          `tenant ${tenant} has no binding for ${unbound.join(', ')} on workflow ${wf.id}`,
        );
      }
      for (const n of names) {
        const bound = Object.hasOwn(mine, n) ? mine[n] : undefined;
        if (bound !== undefined) aliases[n] = bound;
      }
    }
    const stored = (n: string): string => aliases[n] ?? n;
    const current = await repos.secrets.currentVersions([...new Set(names.map(stored))]);
    const missing = [...new Set(names.map(stored).filter((n) => !current.has(n)))];
    if (missing.length > 0) {
      const what =
        Object.keys(aliases).length > 0
          ? `tenant ${tenant ?? ''} sends`
          : 'the workflow references';
      return fail(
        'secret_missing',
        `${what} ${missing.join(', ')}, which ${missing.length === 1 ? 'has' : 'have'} no active version`,
      );
    }
    return ok({
      pins: Object.fromEntries(names.map((n) => [n, current.get(stored(n)) ?? 0])),
      binding: tenant === null ? null : { tenant, aliases },
    });
  }

  /** A source run's tenant, for its handler or child (REQ-384); null with the flag off. */
  async function tenantOfRun(repos: TriggerRepositories, runId: string): Promise<string | null> {
    if (deps.secretBindings !== true) return null;
    if (repos.runs.load === undefined) throw new Error('run loads are not wired');
    return (await repos.runs.load(runId))?.secretBinding?.tenant ?? null;
  }

  /**
   * The tenant a run is for (REQ-384): the calling API key's, or for a re-run, a failure handler
   * or a sub-workflow child, its source run's. A key of one tenant can't re-run another tenant's
   * run. Null with the flag off, so nothing here runs in graded.
   */
  async function tenantFor(
    repos: TriggerRepositories,
    source: AuditSource | null,
    inheritedTenant: string | null | undefined,
  ): Promise<Result<string | null>> {
    if (deps.secretBindings !== true) return ok(null);
    let caller: string | null = null;
    if (source?.actorType === 'api_key' && source.actorId !== null) {
      if (repos.apiKeys === undefined) throw new Error('api keys are not wired');
      caller = await repos.apiKeys.tenantOf(source.actorId);
    }
    if (inheritedTenant != null && caller !== null && caller !== inheritedTenant) {
      return fail(
        'forbidden',
        `a key for tenant ${caller} can't re-run a run for tenant ${inheritedTenant}`,
      );
    }
    return ok(inheritedTenant ?? caller);
  }

  /**
   * The current version of each connection the definition references, read in the trigger's own
   * transaction like the secret pins (REQ-460, D-1272). A name the workspace doesn't have, or a
   * disabled one, refuses the trigger: the run could only fail at that step. Null when
   * connections are off or nothing is referenced; with them off a `$connection` object is v1
   * data and pins nothing.
   */
  async function pinConnections(
    repos: TriggerRepositories,
    definition: TriggerTarget['definition'],
  ): Promise<Result<Readonly<Record<string, number>> | null>> {
    if (deps.connections !== true) return ok(null);
    const names = definitionConnectionNames(definition);
    if (names.length === 0) return ok(null);
    if (repos.connections === undefined) throw new Error('the connection repository is not wired');
    const current = await repos.connections.currentVersions(names);
    const missing = names.filter((n) => !current.has(n));
    if (missing.length > 0) {
      return fail(
        'connection_missing',
        `the workflow uses ${missing.join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} missing or disabled`,
      );
    }
    return ok(Object.fromEntries(names.map((n) => [n, current.get(n) ?? 0])));
  }

  /**
   * Queue admission (REQ-261, D-400), in the trigger's own transaction once every client error
   * has been ruled out, so a refusal never hides one. It reads at most `maxReadyJobs` entries of
   * the partial ready index. A scheduled fire is exempt: refusing it would only skip an
   * occurrence the scheduler already owns. Replays never get here, so a retried request with
   * its Idempotency-Key or webhook-id still gets its run back. The count is a snapshot, so
   * concurrent triggers can overshoot the cap by at most their own number.
   */
  async function queueFull(
    repos: TriggerRepositories,
    workflowId: string,
    triggerType: TriggerType,
    log: Logger,
  ): Promise<ServiceFailure | null> {
    const adm = deps.admission;
    // Neither a schedule occurrence nor a failed run's handler is a caller that can retry.
    if (adm === undefined || triggerType === 'schedule' || triggerType === FAILURE_TRIGGER) {
      return null;
    }
    if (repos.jobs.dueReadyUpTo === undefined) throw new Error('the job backlog is not wired');
    const backlog = await repos.jobs.dueReadyUpTo(adm.maxReadyJobs);
    if (backlog < adm.maxReadyJobs) return null;
    adm.onRefused?.(triggerType);
    log.warn(
      { workflow_id: workflowId, trigger_type: triggerType, max_ready_jobs: adm.maxReadyJobs },
      'trigger refused: queue full',
    );
    return {
      code: 'queue_full',
      message: `${String(adm.maxReadyJobs)} or more runs are already waiting for a worker; retry later`,
      retryAfterSeconds: adm.retryAfterSeconds,
    };
  }

  /**
   * Dunning (REQ-773): an org past its grace gets no new runs from a caller, a schedule or a
   * re-run. A failure handler or a call_workflow child belongs to a run already going, so it
   * still starts and that run can finish.
   */
  async function billingHeld(
    repos: TriggerRepositories,
    triggerType: TriggerType,
    log: Logger,
  ): Promise<ServiceFailure | null> {
    const hold = deps.billingHold;
    if (hold === undefined || triggerType === FAILURE_TRIGGER || triggerType === 'call_workflow') {
      return null;
    }
    if (repos.billingHolds === undefined)
      throw new Error('the billing hold repository is not wired');
    const since = await repos.billingHolds.readOnlySince(hold.graceDays);
    if (since === null) return null;
    log.warn(
      { trigger_type: triggerType, past_due_since: since.toISOString() },
      'trigger refused: payment overdue',
    );
    return {
      code: 'forbidden',
      message: `payment for this organization has been overdue since ${since.toISOString()}; new runs start again once it is paid`,
    };
  }

  /**
   * Suspension (REQ-780): the same reach as dunning. A failure handler or a call_workflow child
   * belongs to a run already going; stopping those is the claim's job, not admission's.
   */
  async function suspended(
    repos: TriggerRepositories,
    triggerType: TriggerType,
    log: Logger,
  ): Promise<ServiceFailure | null> {
    if (
      deps.orgSuspension !== true ||
      triggerType === FAILURE_TRIGGER ||
      triggerType === 'call_workflow'
    ) {
      return null;
    }
    if (repos.orgSuspensions === undefined)
      throw new Error('the org suspension repository is not wired');
    const since = await repos.orgSuspensions.suspendedSince();
    if (since === null) return null;
    log.warn(
      { trigger_type: triggerType, suspended_at: since.toISOString() },
      'trigger refused: org suspended',
    );
    return orgSuspendedFailure(since);
  }

  /**
   * The intake hold gate (REQ-385, D-1760 C1), before the run insert so a refusal commits
   * nothing: KEY SHARE on the workflow row, then the hold and, for a caller that can retry, the
   * held count. A schedule occurrence, a failure handler and a call_workflow child are never
   * refused, as with queue admission; they wait held like any other run. Concurrent triggers can
   * overshoot the cap by their own number. Ok(held) or the refusal.
   */
  async function intakeGate(
    repos: TriggerRepositories,
    workflowId: string,
    triggerType: TriggerType,
    log: Logger,
  ): Promise<Result<boolean>> {
    const gate = deps.intakeHold;
    if (gate === undefined) return ok(false);
    if (repos.intakeHolds === undefined) throw new Error('the intake hold repository is not wired');
    const capped = triggerType === 'manual' || triggerType === 'webhook';
    const state = await repos.intakeHolds.admission(workflowId, capped ? gate.maxHeldRuns : null);
    if (!state.held || !capped || state.heldRuns < gate.maxHeldRuns) return ok(state.held);
    log.warn(
      { workflow_id: workflowId, trigger_type: triggerType, max_held_runs: gate.maxHeldRuns },
      'trigger refused: intake held and full',
    );
    return {
      ok: false,
      error: {
        code: 'queue_full',
        message: `this workflow is on hold with ${String(gate.maxHeldRuns)} or more runs waiting; retry after the hold is released`,
        retryAfterSeconds: gate.retryAfterSeconds,
      },
    };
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
    extra: {
      readonly source: AuditSource | null;
      readonly scheduledFor?: Date;
      /** The failed run an `on_failure` run handles (REQ-238). */
      readonly failureOf?: string;
      /** The call_workflow step that starts a child run (REQ-285). */
      readonly parent?: {
        readonly runId: string;
        readonly stepSeq: number;
        readonly depth: number;
      };
      /** A re-run (REQ-230): the run it re-runs, and whether `wf.version` is pinned. */
      readonly rerunOf?: string;
      readonly pinVersion?: boolean;
      /** The bulk re-run this run is part of (REQ-232), for the audit row. */
      readonly bulkActionId?: string;
      /** A re-run whose caller acknowledged repeats (REQ-482), for the audit row. */
      readonly acknowledgedRepeats?: boolean;
      /** A re-run, a handler or a child keeps its source run's tenant (REQ-384). */
      readonly inheritedTenant?: string | null;
    },
  ): Promise<Result<QueuedRun>> {
    if (wf.status !== 'published' || wf.version === null) {
      return fail('workflow_not_published', `Workflow ${wf.id} is not published`);
    }
    // The serving version, not the draft a live edit may have stored since (REQ-220).
    const tenant = await tenantFor(repos, extra.source, extra.inheritedTenant);
    if (!tenant.ok) return tenant;
    const pins = await pinSecrets(repos, wf, tenant.value);
    if (!pins.ok) return pins;
    const connectionPins = await pinConnections(repos, wf.definition);
    if (!connectionPins.ok) return connectionPins;
    // Operator re-runs still go through admission even when they carry handler provenance.
    const admissionTrigger = extra.rerunOf === undefined ? triggerType : 'manual';
    const halted = await suspended(repos, admissionTrigger, log);
    if (halted !== null) return { ok: false, error: halted };
    const overdue = await billingHeld(repos, admissionTrigger, log);
    if (overdue !== null) return { ok: false, error: overdue };
    // A failure handler or a call_workflow child belongs to a run already going, as with dunning.
    const planned =
      deps.planLimits === true &&
      admissionTrigger !== FAILURE_TRIGGER &&
      admissionTrigger !== 'call_workflow'
        ? await planAdmits(repos, 'runs', log)
        : ok(null);
    if (!planned.ok) return planned;
    // Only a caller can retry, so only a manual run or a webhook is refused here; a schedule
    // occurrence, a handler or a child is the org's own follow-on work.
    const orgFull =
      deps.orgQueue !== undefined &&
      (admissionTrigger === 'manual' || admissionTrigger === 'webhook')
        ? await orgQueueAdmits(repos, log, deps.orgQueue.retryAfterSeconds)
        : null;
    if (orgFull !== null) return { ok: false, error: orgFull };
    const full = await queueFull(repos, wf.id, admissionTrigger, log);
    if (full !== null) return { ok: false, error: full };
    const held = await intakeGate(repos, wf.id, admissionTrigger, log);
    if (!held.ok) return held;
    const high = deps.priorityOffsetMs !== undefined && wf.definition.trigger.priority === 'high';
    const rules = jobQueueRules(wf.definition.trigger, input, deps);
    const created = await repos.runs.createQueued({
      runId: id,
      workflowId: wf.id,
      snapshot: runSnapshot(wf.definition),
      workflowVersion: wf.version,
      triggerType,
      input,
      traceId: trace.traceId,
      traceParent: trace.traceParent,
      ...(pins.value.pins === null ? {} : { secretPins: pins.value.pins }),
      ...(pins.value.binding === null ? {} : { secretBinding: pins.value.binding }),
      ...(connectionPins.value === null ? {} : { connectionPins: connectionPins.value }),
      ...(high ? { priorityCredit: true } : {}),
      ...(rules.concurrency === undefined ? {} : { concurrencyKey: true }),
      ...(rules.throttle === undefined ? {} : { throttleKey: true }),
      triggeredByUserId: extra.source?.actorType === 'user' ? extra.source.actorId : null,
      ...(extra.scheduledFor === undefined ? {} : { scheduledFor: extra.scheduledFor }),
      ...(extra.rerunOf === undefined ? {} : { rerunOf: extra.rerunOf }),
      ...(extra.failureOf === undefined ? {} : { failureOf: extra.failureOf }),
      ...(extra.parent === undefined ? {} : { parent: extra.parent }),
      ...(extra.pinVersion === true ? { pinVersion: true } : {}),
    });
    if (created.kind === 'not_published') {
      return fail('workflow_not_published', `Workflow ${wf.id} is not published`);
    }
    if (created.kind === 'changed') {
      return fail('workflow_changed', `Workflow ${wf.id} changed while triggering`);
    }
    // Only a scheduled run (REQ-233) or a handler run (REQ-238) can collide: the occurrence or
    // the failed run already has its run.
    if (created.kind === 'duplicate') return ok({ runId: created.runId, replayed: true });
    const priorityMs = high ? deps.priorityOffsetMs : 0;
    if (deps.intakeHold === undefined) {
      await repos.jobs.enqueue(id, priorityMs, rules.concurrency, rules.throttle);
    } else {
      if (repos.jobs.enqueueAtIntake === undefined) throw new Error('enqueueAtIntake is not wired');
      await repos.jobs.enqueueAtIntake(
        id,
        priorityMs,
        held.value,
        rules.concurrency,
        rules.throttle,
      );
    }
    // A replay or a duplicate occurrence started nothing, so only a new run is audited.
    if (extra.source !== null) {
      await recordAudit(repos.audit, extra.source, {
        area: 'runs',
        action: extra.rerunOf === undefined ? 'triggered' : 'rerun',
        targetType: 'run',
        targetId: id,
        summary: {
          workflow_id: wf.id,
          trigger_type: triggerType,
          ...(extra.rerunOf === undefined
            ? {}
            : { rerun_of: extra.rerunOf, workflow_version: wf.version }),
          ...(extra.bulkActionId === undefined ? {} : { bulk_action_id: extra.bulkActionId }),
          ...(extra.acknowledgedRepeats === true ? { acknowledged_repeats: true } : {}),
          ...(extra.scheduledFor === undefined
            ? {}
            : { scheduled_for: extra.scheduledFor.toISOString() }),
          ...(extra.failureOf === undefined ? {} : { failure_of: extra.failureOf }),
          ...(extra.parent === undefined
            ? {}
            : { parent_run_id: extra.parent.runId, parent_step_seq: extra.parent.stepSeq }),
          ...(pins.value.binding === null ? {} : { tenant: pins.value.binding.tenant }),
        },
      });
    }
    // The failure router logs after its cursor transaction commits (D-511), the child router too.
    if (extra.failureOf === undefined && extra.parent === undefined) {
      log.info(
        {
          workflow_id: wf.id,
          run_id: id,
          trace_id: trace.traceId,
          trigger_type: triggerType,
        },
        'run queued',
      );
    }
    return ok(planned.value === null ? { runId: id } : { runId: id, planWarning: planned.value });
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
    /**
     * The key alone names the request (REQ-468): an inbound email's message id is the provider's
     * own, so a retry replays even if the parsed body differs, say after a deploy changed a cap.
     */
    keyOnly = false,
    /**
     * REQ-469: the pre-read's verdict, reused while the trigger still names the same secret and
     * scheme, so a vendor request isn't verified (two secret reads, two unwraps) a second time.
     */
    preVerified?: PreVerified,
  ): Promise<Result<QueuedRun>> =>
    within(runTrace(workflowId), (trace) =>
      deps.uow.transaction(async (repos) => {
        const wf = await repos.workflows.getTriggerTarget(workflowId);
        const refused = check(wf);
        if (refused !== null && (triggerType !== 'manual' || idempotencyKey === undefined)) {
          return { ok: false, error: refused };
        }
        if (wf === null) return fail('not_found', `Workflow ${workflowId} not found`);
        // A signed webhook (REQ-224, REQ-469): verified before anything is claimed. With dedupe on,
        // its verified delivery id is the trigger key, so a redelivery replays.
        let key = idempotencyKey;
        let anyBody = keyOnly;
        const {
          signing_secret: signingSecret,
          signature_scheme: scheme,
          dedupe,
        } = wf.definition.trigger;
        if (triggerType === 'webhook' && signingSecret !== undefined) {
          const reused =
            preVerified !== undefined &&
            preVerified.signingSecret === signingSecret &&
            preVerified.scheme === scheme;
          const verified = reused
            ? ok(preVerified.signed)
            : await checkSignature(repos, signingSecret, scheme, signed, log);
          if (!verified.ok) return verified;
          if (dedupe === true) {
            key = verified.value.key;
            anyBody = verified.value.anyBody;
          }
        }
        const id = runId();
        // The key is claimed before the run exists, so a concurrent request with the same key
        // waits here until this one commits or rolls back. A failure below rolls the claim back
        // with the transaction, so the key stays free (D-317).
        if (key !== undefined) {
          if (repos.triggerKeys === undefined) throw new Error('trigger keys are not wired');
          // A tenant key's request names its tenant too (REQ-384), so another tenant reusing the
          // same key and body is refused instead of handed a run that spent the first one's secret.
          const keyTenant =
            deps.secretBindings === true &&
            source?.actorType === 'api_key' &&
            source.actorId !== null &&
            repos.apiKeys !== undefined
              ? await repos.apiKeys.tenantOf(source.actorId)
              : null;
          const [digest, legacy] = triggerDigests(input, keyTenant);
          const claim = await repos.triggerKeys.claim({
            workflowId,
            key,
            requestSha256: digest,
            runId: id,
            windowSeconds: TRIGGER_KEY_WINDOW_SECONDS,
          });
          if (claim.kind === 'existing') {
            if (
              !anyBody &&
              !claim.requestSha256.equals(digest) &&
              // A claim from before the separator (D-2902) replays only to its own tenant's run.
              !(
                legacy?.equals(claim.requestSha256) === true &&
                (await tenantOfRun(repos, claim.runId)) === keyTenant
              )
            ) {
              return fail(
                'idempotency_key_reused',
                'Idempotency-Key was already used with a different request body',
              );
            }
            log.info({ workflow_id: workflowId, run_id: claim.runId }, 'trigger replayed');
            return ok({ runId: claim.runId, replayed: true });
          }
        }
        // A refused handler start rolls back a fresh claim. A live key already returned above.
        if (refused !== null) return { ok: false, error: refused };
        // REQ-622: refuse a body the serving version says it can't use, before any run exists.
        // Inside the transaction, so a claimed Idempotency-Key rolls back with the refusal.
        const inputSchema = wf.definition.usage?.input_schema;
        if (deps.inputCheck !== undefined && inputSchema !== undefined && wf.version !== null) {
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

  /** One re-run attempt in the caller's transaction; `changed` comes back for it to retry. */
  const rerunIn: TriggerService['rerunIn'] = async (repos, sourceRunId, options, log, source) => {
    if (repos.runs.load === undefined) throw new Error('run loads are not wired');
    // Held against a retention purge until commit, so the new run's link can't point at a
    // run deleted under it (D-328).
    const original = await repos.runs.load(sourceRunId, { keyShare: true });
    if (original === null) return fail('not_found', `Run ${sourceRunId} not found`);
    if (!FINISHED.has(original.status)) {
      return fail(
        'run_not_finished',
        `Run ${sourceRunId} is ${original.status}; only a finished run can be re-run`,
      );
    }
    const serving = await repos.workflows.getTriggerTarget(original.workflowId);
    if (serving === null) return fail('not_found', `Workflow ${original.workflowId} not found`);
    let target: TriggerTarget = serving;
    if (options.version === 'original') {
      const version = original.workflowVersion ?? null;
      // Not a retryable conflict: the same body can never succeed for this run.
      if (version === null) {
        return fail(
          'invalid_request',
          `Run ${sourceRunId} predates workflow versions, so its version can't be re-run; send "version": "current"`,
        );
      }
      // The run's snapshot is that version's definition, frozen when it started (REQ-220).
      target = { ...serving, version, definition: original.snapshot };
    }
    const workflowVersion = target.version;
    if (workflowVersion === null) {
      return fail('workflow_not_published', `Workflow ${original.workflowId} is not published`);
    }
    const handlerRerun = original.triggerType === FAILURE_TRIGGER;
    const refused = checkManual(target);
    if (refused !== null && !handlerRerun) return { ok: false, error: refused };
    const id = runId();
    const triggerType = handlerRerun ? FAILURE_TRIGGER : 'manual';
    const res = await within(runTrace(original.workflowId), (trace) =>
      queueIn(repos, target, id, triggerType, options.input ?? original.input, trace, log, {
        source,
        rerunOf: original.id,
        pinVersion: options.version === 'original',
        ...(options.bulkActionId === undefined ? {} : { bulkActionId: options.bulkActionId }),
        ...(options.acknowledgedRepeats === true ? { acknowledgedRepeats: true } : {}),
        inheritedTenant: original.secretBinding?.tenant ?? null,
      }),
    );
    if (!res.ok) return res;
    log.info(
      { run_id: id, rerun_of: original.id, workflow_version: workflowVersion },
      'run re-run',
    );
    return ok({ runId: id, rerunOf: original.id, workflowVersion });
  };

  const rerunAttempt = (
    sourceRunId: string,
    options: RerunOptions,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<QueuedRerun>> =>
    deps.uow.transaction((repos) => rerunIn(repos, sourceRunId, options, log, source));

  return {
    rerunIn,
    async rerun(sourceRunId, options, log, source) {
      const first = await rerunAttempt(sourceRunId, options, log, source);
      // As for a trigger (D-094): a publish in between moved the serving version; read again.
      if (first.ok || first.error.code !== 'workflow_changed' || options.version !== 'current') {
        return first;
      }
      return rerunAttempt(sourceRunId, options, log, source);
    },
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
    failureIn: (repos, failed, log) =>
      within(runTrace(failed.handlerId), async (trace) => {
        const existing = await repos.runs.findFailureHandlerRunId(failed.runId);
        if (existing !== null) return ok({ runId: existing, replayed: true });
        // A definition names another workflow by slug (REQ-705): the id in single mode.
        const wf = await repos.workflows.getTriggerTarget(failed.handlerId, 'slug');
        if (wf === null) {
          return fail('workflow_not_published', `Workflow ${failed.handlerId} does not exist`);
        }
        if (wf.status !== 'published' || wf.version === null) {
          return fail('workflow_not_published', `Workflow ${wf.id} is not published`);
        }
        if (wf.definition.trigger.type !== FAILURE_TRIGGER) {
          return fail(
            'workflow_not_published',
            `Workflow ${failed.handlerId} has no serving ${FAILURE_TRIGGER} trigger`,
          );
        }
        // The handler sees what failed, as {{trigger.body.failed_run.*}}.
        const input = {
          failed_run: {
            id: failed.runId,
            workflow_id: failed.workflowId,
            error_code: failed.errorCode,
            node_id: failed.nodeId,
            failed_at: failed.failedAt.toISOString(),
            ...undoContext(failed.input, failed.succeeded),
          },
        };
        return queueIn(repos, wf, runId(), FAILURE_TRIGGER, input, trace, log, {
          source: FAILURE_ROUTER_SOURCE,
          failureOf: failed.runId,
          inheritedTenant: await tenantOfRun(repos, failed.runId),
        });
      }),
    childIn: (repos, call, log) =>
      within(runTrace(call.workflowId), async (trace) => {
        const existing = await repos.runs.findChildRunId(call.parentRunId, call.stepSeq);
        if (existing !== null) return ok({ runId: existing, replayed: true });
        const wf = await repos.workflows.getTriggerTarget(call.workflowId, 'slug');
        if (wf === null) return fail('not_found', `Workflow ${call.workflowId} not found`);
        // A handler runs only for a failed run, never as a step's child.
        const refused = checkManual(wf);
        if (refused !== null) return { ok: false, error: refused };
        if (wf.status !== 'published' || wf.version === null) {
          return fail('workflow_not_published', `Workflow ${wf.id} is not published`);
        }
        const inputSchema = wf.definition.usage?.input_schema;
        if (deps.inputCheck !== undefined && inputSchema !== undefined) {
          const problems = deps.inputCheck.check(wf.id, wf.version, inputSchema, call.input);
          const [first] = problems;
          if (first !== undefined) {
            return fail(
              'input_invalid',
              `${first.path} ${first.message} (input_schema of version ${String(wf.version)})`,
              problems,
            );
          }
        }
        return queueIn(repos, wf, runId(), 'call_workflow', call.input, trace, log, {
          source: CHILD_RUN_SOURCE,
          parent: { runId: call.parentRunId, stepSeq: call.stepSeq, depth: call.depth },
          inheritedTenant: await tenantOfRun(repos, call.parentRunId),
        });
      }),
    manual: (workflowId, input, log, source, idempotencyKey) =>
      trigger(workflowId, 'manual', input, checkManual, log, source, idempotencyKey),
    webhook: (workflowId, secret, body, log, signed) =>
      hook(workflowId, secret, body, log, signed, undefined),
    inboundEmail: (workflowId, secret, body, log, key) =>
      hook(workflowId, secret, body, log, undefined, key),
  };

  async function hook(
    workflowId: string,
    secret: string | undefined,
    body: Readonly<Record<string, unknown>>,
    log: Logger,
    signed: SignedRequest | undefined,
    key: string | undefined,
  ): Promise<Result<QueuedRun>> {
    // The limit is asked outside the trigger's transaction, so a request waiting for the
    // limiter's connection never holds one the run insert needs. A short read checks the
    // credential first, and its refusal is the answer: junk costs one read, never the limit
    // or a second transaction. That's X-Relay-Secret, or for a vendor scheme, which has no
    // such header, the vendor's signature (REQ-469). A Standard Webhooks signature is checked
    // later, after the relay secret already proved the caller.
    let preVerified: PreVerified | undefined;
    if (deps.admitWebhook !== undefined) {
      const read = await deps.uow.transaction(async (repos): Promise<Result<null>> => {
        const target = await repos.workflows.getTriggerTarget(workflowId);
        const refused = checkWebhook(target, workflowId, secret);
        if (refused !== null) return { ok: false, error: refused };
        const t = target?.definition.trigger;
        if (t?.signing_secret !== undefined && isVendorScheme(t.signature_scheme)) {
          const verified = await checkSignature(
            repos,
            t.signing_secret,
            t.signature_scheme,
            signed,
            log,
          );
          if (!verified.ok) return verified;
          preVerified = {
            signingSecret: t.signing_secret,
            scheme: t.signature_scheme,
            signed: verified.value,
          };
        }
        return ok(null);
      });
      if (!read.ok) return read;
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
      key,
      signed,
      key !== undefined,
      preVerified,
    );
  }
}
