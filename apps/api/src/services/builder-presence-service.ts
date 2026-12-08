import type {
  ApiKeyRepository,
  BuilderPresenceRepository,
  LockRow,
  Presence,
  PresenceRow,
  UnitOfWork,
  UserRepository,
  WorkflowRepository,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { fail, ok, type Result } from './result.js';

/**
 * A tab that sent nothing for this long has closed or slept, so it drops out of the list. Three
 * missed heartbeats, so one slow request never makes an avatar blink.
 */
export const PRESENCE_WINDOW_SECONDS = 30;
export const HEARTBEAT_SECONDS = 10;
/** The edit lock outlives two missed heartbeats, then anyone may take it without asking. */
export const LOCK_SECONDS = 30;

export interface PresenceView {
  readonly viewers: readonly (PresenceRow & { readonly you: boolean })[];
  readonly lock: (LockRow & { readonly yours: boolean }) | null;
  readonly takenFromYou: boolean;
}

/** Builder presence and the soft edit lock (REQ-330). Nothing that saves or runs reads either. */
export interface BuilderPresenceService {
  /**
   * Says the caller has the builder open; it keeps editing only if it still holds the lock. A
   * take-over is reported on the first heartbeat after it, then cleared.
   */
  heartbeat(workflowId: string, source: AuditSource): Promise<Result<PresenceView>>;
  /** Takes or extends the lock; a lock someone else holds is left alone unless `takeOver`. */
  edit(workflowId: string, source: AuditSource, takeOver: boolean): Promise<Result<PresenceView>>;
  /** The tab closed: drop out of the list and let go of the lock. */
  leave(workflowId: string, source: AuditSource): Promise<Result<null>>;
}

type Repos = {
  readonly workflows: Pick<WorkflowRepository, 'get'>;
  readonly builderPresence: BuilderPresenceRepository;
  readonly users: Pick<UserRepository, 'get'>;
  readonly apiKeys: Pick<ApiKeyRepository, 'get'>;
};

/** The same `type:id` an audit row's actor reads as, so one person is one avatar in every tab. */
const principalOf = (s: AuditSource): string =>
  s.actorId === null ? s.actorType : `${s.actorType}:${s.actorId}`;

// The tables' CHECK, in characters as Postgres counts them: a longer email or key name would
// fail the insert with a 500, so the label shown is cut instead (issue #617).
const MAX_LABEL = 320;
const clipLabel = (label: string): string => {
  // Code points, not graphemes: that is what length() and the CHECK count.
  let count = 0;
  let keep = 0;
  for (const ch of label) {
    count += 1;
    if (count > MAX_LABEL) return `${label.slice(0, keep)}…`;
    if (count < MAX_LABEL) keep += ch.length;
  }
  return label;
};

async function presenceOf(repos: Repos, s: AuditSource): Promise<Presence> {
  const principal = principalOf(s);
  if (s.actorType === 'user' && s.actorId !== null) {
    const user = await repos.users.get(s.actorId);
    return { principal, label: clipLabel(user?.email ?? 'A signed-in user') };
  }
  if (s.actorType === 'api_key' && s.actorId !== null) {
    const key = await repos.apiKeys.get(s.actorId);
    return { principal, label: clipLabel(key === null ? 'An API key' : `API key ${key.name}`) };
  }
  return { principal, label: s.actorType === 'demo_token' ? 'Demo token' : 'Relay' };
}

async function viewOf(repos: Repos, workflowId: string, me: string): Promise<PresenceView> {
  const lock = await repos.builderPresence.lock(workflowId);
  const live = await repos.builderPresence.live(workflowId, PRESENCE_WINDOW_SECONDS);
  return {
    viewers: live.map((v) => ({
      ...v,
      // A row's flag is what its tab last said; the lock is what holds now.
      editing: lock?.holder === v.principal,
      you: v.principal === me,
    })),
    lock: lock === null ? null : { ...lock, yours: lock.holder === me },
    takenFromYou: lock !== null && lock.holder !== me && lock.takenFrom === me,
  };
}

const notFound = <T>(id: string) => fail<T>('not_found', `Workflow ${id} not found`);

export function createBuilderPresenceService(deps: {
  readonly uow: UnitOfWork<Repos>;
}): BuilderPresenceService {
  const { uow } = deps;
  return {
    heartbeat: (id, source) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(id)) === null) return notFound<PresenceView>(id);
        const me = await presenceOf(repos, source);
        const view = await viewOf(repos, id, me.principal);
        // Lock row before presence row, as a claim takes them, so the two never deadlock.
        // Only the heartbeat that clears the notice reports it, so it shows once even across tabs.
        const told =
          view.takenFromYou && (await repos.builderPresence.acknowledge(id, me.principal));
        await repos.builderPresence.touch(id, me, view.lock?.yours === true);
        // Read again so a first heartbeat lists the caller too (unless 50 others sort before it).
        const seen = await viewOf(repos, id, me.principal);
        return ok({ ...seen, takenFromYou: told });
      }),
    edit: (id, source, takeOver) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(id)) === null) return notFound<PresenceView>(id);
        const me = await presenceOf(repos, source);
        const lock = await repos.builderPresence.claim(id, me, LOCK_SECONDS, takeOver);
        await repos.builderPresence.touch(id, me, lock.holder === me.principal);
        return ok(await viewOf(repos, id, me.principal));
      }),
    leave: (id, source) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(id)) === null) return notFound<null>(id);
        await repos.builderPresence.leave(id, principalOf(source));
        return ok(null);
      }),
  };
}
