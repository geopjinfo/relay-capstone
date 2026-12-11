import {
  isDatabaseFailure,
  type ClaimFilter,
  type ClaimOutcome,
  type JobRepository,
  type RunRepository,
  type StepRepository,
  type UnitOfWork,
  type WaitpointRepository,
} from '@relay/db';
import {
  DomainError,
  LeaseLostError,
  maxReclaimsError,
  reclaimCapExceeded,
  type Lease,
} from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import type { WorkerMetrics } from '../observability/metrics.js';
import { acrossWorkspaces, inWorkspace } from '../tenancy/worker-scope.js';

/**
 * A claimed lease, the workspace its run belongs to (REQ-714 part two) and its org, which picks
 * the SSRF guard's org egress exception (REQ-719); a lease without an org gets the plain guard.
 */
export type ClaimedLease = Lease & { readonly workspaceId: string; readonly orgId?: string };

const leaseOf = (claim: ClaimOutcome): ClaimedLease => ({
  ...claim.lease,
  workspaceId: claim.workspaceId,
  ...(claim.orgId === null ? {} : { orgId: claim.orgId }),
});

export interface LeaseSettings {
  readonly owner: string;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  /**
   * How long one beat may wait in Postgres (D-1692): the interval, but never above the pool's
   * statement timeout, which the client's own query timeout is sized against.
   */
  readonly beatTimeoutMs?: number;
  /** Over this many reclaims a run ends `failed` with `max_reclaims_exceeded` (REQ-058). */
  readonly maxReclaims: number;
  /**
   * Engine features this worker can run (REQ-223b, D-313). The claim skips a run that needs one
   * it lacks; absent means none, so only runs that need nothing are claimed.
   */
  readonly features?: readonly string[];
  /**
   * RELAY_CONCURRENCY_KEYS (REQ-264): claim with the keyed claim, one job per transaction, so no
   * concurrency key goes over its limit. Off, the claim statements are the graded ones.
   */
  readonly concurrencyKeys?: boolean;
  /**
   * RELAY_FAIR_CLAIM (REQ-742): claim with the fair claim, one job per transaction, holding each
   * org under `orgCap` live leases when set, and, with `planCaps` (multi mode, REQ-744), under its
   * plan's `running_jobs`. Off, the claim statements are the graded ones.
   */
  readonly fairClaim?: { readonly orgCap: number | null; readonly planCaps: boolean };
  /**
   * Multi mode (REQ-780 part two): every claim passes over suspended orgs' jobs, which stay
   * queued until the suspension is lifted. Off, the claim statements are the ones before it.
   */
  readonly skipSuspendedOrgs?: boolean;
}

export interface LeaseServiceDeps {
  readonly log: Logger;
  /** Claim wait, reclaims and cap endings; absent in tests that don't read them. */
  readonly metrics?: Pick<WorkerMetrics, 'claimed' | 'runEnded'>;
  /** The short wait before polling again after a contended keyed claim; tests pass a no-op. */
  readonly contendedPause?: () => Promise<void>;
}

/** What a poison release did, for the one error log line (REQ-072). */
export interface PoisonRelease {
  /** The open step's seq, or the next one's when no row was open. */
  readonly stepSeq: number;
  readonly stepOpen: boolean;
  /** After this release's bump. */
  readonly reclaimCount: number;
  readonly delayMs: number;
}

/** What the lease service touches; the worker passes its full repositories. */
export interface LeaseRepositories {
  readonly jobs: Pick<
    JobRepository,
    | 'claimNext'
    | 'claimKeyed'
    | 'claimFair'
    | 'claimBatch'
    | 'heartbeat'
    | 'release'
    | 'fence'
    | 'finish'
    | 'releaseAfterError'
  >;
  readonly runs: Pick<RunRepository, 'advance' | 'load'>;
  readonly steps: Pick<StepRepository, 'closeOpen' | 'findOpen'>;
  readonly waitpoints: Pick<WaitpointRepository, 'closeOpen'>;
}

/** Claim, renew and release a lease; each call is its own short transaction. */
export interface LeaseService {
  readonly settings: LeaseSettings;
  /**
   * The next due run, or null when there's nothing to do. A run claimed past the reclaim cap is
   * ended in the claim transaction and never returned.
   */
  claim(): Promise<ClaimedLease | null>;
  /**
   * Claims up to limit runs; each one past the reclaim cap is ended in its own transaction, and
   * then the batch's other leases are renewed before they are returned.
   */
  claimMany(limit: number): Promise<ClaimedLease[]>;
  /** Throws LeaseLostError when another claim owns the run or the job was released. */
  heartbeat(lease: Lease): Promise<void>;
  /**
   * Hands the run back, due again after `delayMs`, on drain or stop. Keeps `jobs.last_error`:
   * a release is not a successful checkpoint. Poison runs use releasePoisoned.
   */
  release(lease: Lease, delayMs: number): Promise<void>;
  /**
   * The poison-run release (SAD 9g): one fenced transaction bumps `reclaim_count`, writes
   * `message` to `jobs.last_error` and makes the job due after `backoffMs(reclaimCount)`. The
   * next claim applies the reclaim cap. Null when the lease was already lost.
   */
  releasePoisoned(
    lease: Lease,
    message: string,
    backoffMs: (reclaimCount: number) => number,
  ): Promise<PoisonRelease | null>;
  /**
   * After a checkpoint failed on a database error (REQ-646, D-1003): the same fenced release as
   * releasePoisoned, so the run resumes from what committed without waiting out the lease, and
   * the bumped reclaim_count keeps the reclaim cap over a checkpoint that always fails. Null when
   * the lease was already lost, for example because the failed COMMIT landed and ended it.
   */
  releaseAfterDatabaseFailure(
    lease: Lease,
    message: string,
    backoffMs: (reclaimCount: number) => number,
  ): Promise<PoisonRelease | null>;
}

/** Bounds one claim() call, so a backlog of capped runs can't hold the loop. */
const MAX_CAPPED_PER_CLAIM = 10;

/**
 * Keyed claims that lost a key's lock, or found it full, before claim() reports nothing to do
 * (REQ-264). A loss means another worker is taking that key's job right now, so polling again at
 * once finds the next job instead of idling a poll interval behind a hot key.
 */
const MAX_CONTENDED_REPOLLS = 3;

const contendedPauseDefault = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 20)));

export function createLeaseService(
  uow: UnitOfWork<LeaseRepositories>,
  settings: LeaseSettings,
  deps: LeaseServiceDeps,
): LeaseService {
  // Passed only when on, so a single-mode claim makes exactly the call it made before.
  const suspendedFilter: [] | [ClaimFilter] =
    settings.skipSuspendedOrgs === true ? [{ skipSuspendedOrgs: true }] : [];
  async function endIfCapped(repos: LeaseRepositories, claim: ClaimOutcome): Promise<boolean> {
    const { lease, reclaimCount, lastError } = claim;
    if (!reclaimCapExceeded(reclaimCount, settings.maxReclaims)) return false;
    const error = maxReclaimsError(settings.maxReclaims, lastError);
    // Under the job row, which the claim or the fence holds (D-067), so every other writer of
    // these steps, waitpoints and the run waits on the job row first and the order below is safe.
    await repos.steps.closeOpen(lease, 'failed', error);
    await repos.waitpoints.closeOpen(lease);
    await repos.runs.advance(lease, { status: 'failed', error });
    await repos.jobs.finish(lease);
    return true;
  }

  function recordClaim({ lease, reclaimCount, waitedMs }: ClaimOutcome, capped: boolean): void {
    deps.metrics?.claimed({ reclaimed: lease.reclaimed, waitedMs });
    if (!capped) return;
    deps.metrics?.runEnded('failed');
    deps.log.error(
      { run_id: lease.runId, lease_version: lease.leaseVersion, reclaim_count: reclaimCount },
      'run ended: max_reclaims_exceeded',
    );
  }

  /**
   * Ends a claimed run past the cap in its own transaction, in its run's workspace. A batch can
   * hold runs from several workspaces, and ending one scopes its transaction to that workspace
   * (the fence's set_config), so the next one's rows would be out of sight (REQ-714 part three).
   * False if it could not be ended: its lease then expires and the next claim tries again.
   */
  async function endCappedAlone(claim: ClaimOutcome): Promise<boolean> {
    try {
      const { ended } = await inWorkspace(claim.workspaceId, () =>
        uow.transaction(async (repos) => {
          // A checkpoint like any other: the fenced job row first, then the run's rows.
          // The fence clears jobs.last_error; the claim's copy already went into the run's error.
          await repos.jobs.fence(claim.lease);
          return { ok: true, ended: await endIfCapped(repos, claim) };
        }),
      );
      return ended;
    } catch (err) {
      deps.log.error(
        { run_id: claim.lease.runId, lease_version: claim.lease.leaseVersion, err },
        'ending a run past max_reclaims failed; it is retried when its lease expires',
      );
      return false;
    }
  }

  /** The leases to run, or null when every claimed job was past the cap. */
  async function claimBatchOnce(limit: number): Promise<ClaimedLease[] | null> {
    const { claims } = await uow.transaction(async (repos) => ({
      ok: true,
      claims: await repos.jobs.claimBatch(
        settings.owner,
        settings.leaseMs,
        limit,
        settings.features ?? [],
        ...suspendedFilter,
      ),
    }));
    const leases: ClaimedLease[] = [];
    let endedAny = false;
    for (const claim of claims) {
      if (!reclaimCapExceeded(claim.reclaimCount, settings.maxReclaims)) {
        recordClaim(claim, false);
        leases.push(leaseOf(claim));
      } else {
        endedAny = true;
        if (await endCappedAlone(claim)) recordClaim(claim, true);
      }
    }
    // The claim set every expiry from its own start; ending capped jobs since then used up lease time.
    const live = endedAny ? await renewed(leases) : leases;
    return claims.length > 0 && live.length === 0 ? null : live;
  }

  /**
   * Renews each lease in its own transaction, in its run's workspace, before the batch is handed
   * out (#249). A lease lost meanwhile is dropped; one that failed to renew on a database error
   * is kept, as a failed heartbeat is, and its heartbeat tries again.
   */
  async function renewed(batch: readonly ClaimedLease[]): Promise<ClaimedLease[]> {
    const renewals = await Promise.allSettled(
      batch.map(async (lease) => {
        await inWorkspace(lease.workspaceId, () => heartbeat(lease));
        return lease;
      }),
    );
    const live: ClaimedLease[] = [];
    for (const [index, renewal] of renewals.entries()) {
      const lease = batch[index];
      if (lease === undefined) continue;
      if (renewal.status === 'fulfilled') {
        live.push(renewal.value);
        continue;
      }
      const err = renewal.reason;
      const lost = err instanceof LeaseLostError;
      if (!lost && !isDatabaseFailure(err)) throw err;
      if (!lost) live.push(lease);
      deps.log.warn(
        { run_id: lease.runId, lease_version: lease.leaseVersion, err },
        lost
          ? 'lease lost while the batch ended capped runs (reclaimed or released)'
          : 'renewing a batch lease after ending capped runs failed; its heartbeat retries',
      );
    }
    return live;
  }

  /** One claim transaction; the keyed claim re-polls a few times while contended. */
  async function claimOnce(): Promise<{ claimed: ClaimOutcome | null; capped: boolean }> {
    const fair = settings.fairClaim;
    if (fair !== undefined) {
      return uow.transaction(async (repos) => {
        const claimed = await repos.jobs.claimFair(
          settings.owner,
          settings.leaseMs,
          fair.orgCap,
          settings.features ?? [],
          suspendedFilter[0],
          fair.planCaps,
        );
        return {
          ok: true,
          claimed,
          capped: claimed !== null && (await endIfCapped(repos, claimed)),
        };
      });
    }
    if (settings.concurrencyKeys !== true) {
      return uow.transaction(async (repos) => {
        const claimed = await repos.jobs.claimNext(
          settings.owner,
          settings.leaseMs,
          settings.features ?? [],
          ...suspendedFilter,
        );
        return {
          ok: true,
          claimed,
          capped: claimed !== null && (await endIfCapped(repos, claimed)),
        };
      });
    }
    for (let attempt = 0; ; attempt += 1) {
      const res = await uow.transaction(async (repos) => {
        const claimed = await repos.jobs.claimKeyed(
          settings.owner,
          settings.leaseMs,
          settings.features ?? [],
          ...suspendedFilter,
        );
        if (claimed === null || claimed.kind === 'contended') {
          return { ok: true, claimed, capped: false };
        }
        return { ok: true, claimed, capped: await endIfCapped(repos, claimed) };
      });
      if (res.claimed?.kind !== 'contended') return { claimed: res.claimed, capped: res.capped };
      if (attempt >= MAX_CONTENDED_REPOLLS) return { claimed: null, capped: false };
      await (deps.contendedPause ?? contendedPauseDefault)();
    }
  }

  async function claim(): Promise<ClaimedLease | null> {
    for (let i = 0; i < MAX_CAPPED_PER_CLAIM; i += 1) {
      const { claimed, capped } = await claimOnce();
      if (claimed === null) return null;
      recordClaim(claimed, capped);
      if (!capped) return leaseOf(claimed);
    }
    return null;
  }

  // A claim reads every workspace's queue, so it is the worker's one cross-workspace job path;
  // whatever runs under the lease after it acts in the run's own workspace (poll loop).
  return {
    settings,
    claim: () => acrossWorkspaces(claim),
    claimMany: (limit) => acrossWorkspaces(() => claimMany(limit)),
    heartbeat,
    releasePoisoned: releaseWithReclaim,
    releaseAfterDatabaseFailure: releaseWithReclaim,
    release,
  };

  async function claimMany(limit: number): Promise<ClaimedLease[]> {
    // The keyed and fair claims take one job per transaction (D-1695, D-2015), each committed
    // before the next, so the next one counts its lease.
    if (settings.concurrencyKeys === true || settings.fairClaim !== undefined) {
      const leases: ClaimedLease[] = [];
      while (leases.length < limit) {
        const lease = await claim();
        if (lease === null) break;
        leases.push(lease);
      }
      return leases;
    }
    // Like claim(): a batch of only capped jobs made progress, so try again rather than idle
    // a poll interval while runnable jobs wait behind them.
    for (let i = 0; i < MAX_CAPPED_PER_CLAIM; i += 1) {
      const leases = await claimBatchOnce(limit);
      if (leases !== null) return leases;
    }
    return [];
  }

  async function heartbeat(lease: Lease): Promise<void> {
    await uow.transaction(async (repos) => {
      // Bounded by the interval: the next beat starts on time instead of after a stuck one.
      await repos.jobs.heartbeat(lease, settings.beatTimeoutMs ?? settings.heartbeatMs);
      return { ok: true };
    });
  }

  async function release(lease: Lease, delayMs: number): Promise<void> {
    // No fence: release has the same lease guard, and the fence would clear last_error.
    await uow.transaction(async (repos) => {
      await repos.jobs.release(lease, delayMs);
      return { ok: true };
    });
  }

  async function releaseWithReclaim(
    lease: Lease,
    message: string,
    backoffMs: (reclaimCount: number) => number,
  ): Promise<PoisonRelease | null> {
    try {
      const res = await uow.transaction(async (repos) => {
        // The job row first (D-067). The fence clears last_error; the release writes it again.
        await repos.jobs.fence(lease);
        await repos.runs.advance(lease, { countReclaim: true });
        const run = await repos.runs.load(lease.runId);
        if (run === null) {
          throw new DomainError('unreachable', `leased run ${lease.runId} is missing`);
        }
        const open = await repos.steps.findOpen(lease.runId);
        const delayMs = backoffMs(run.reclaimCount);
        await repos.jobs.releaseAfterError(lease, delayMs, message);
        return {
          ok: true,
          released: {
            // No open row: the error came while planning or running the next step.
            stepSeq: open?.stepSeq ?? run.stepsExecuted + 1,
            stepOpen: open !== null,
            reclaimCount: run.reclaimCount,
            delayMs,
          },
        };
      });
      return res.released;
    } catch (err) {
      // Another worker owns the run now, or it ended: nothing of ours to release.
      if (err instanceof LeaseLostError) return null;
      throw err;
    }
  }
}
