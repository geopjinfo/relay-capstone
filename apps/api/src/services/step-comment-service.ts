import { randomBytes } from 'node:crypto';
import type {
  ApiKeyRepository,
  CommentRow,
  MembersRepository,
  UnitOfWork,
  UserRepository,
  WorkflowCommentRepository,
  WorkflowRepository,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { actorLabel, principalOf } from '../lib/actor-label.js';
import { fail, ok, type Result } from './result.js';

/** Enough for a long review, small enough that one list stays one quick read. */
export const COMMENT_CAP = 1_000;
const MENTION_CAP = 20;
const MENTION_LOOKUPS = 50;

export interface CommentView {
  readonly id: string;
  readonly nodeId: string;
  readonly body: string;
  readonly author: string;
  readonly yours: boolean;
  readonly mentions: readonly string[];
  readonly mentionsYou: boolean;
  readonly createdAt: Date;
}

export interface ThreadView extends CommentView {
  readonly resolvedAt: Date | null;
  readonly resolvedBy: string | null;
  readonly replies: readonly CommentView[];
}

/** Review comments on steps (REQ-331). Nothing that saves, publishes or runs reads them. */
export interface StepCommentService {
  list(
    workflowId: string,
    nodeId: string | undefined,
    source: AuditSource,
  ): Promise<Result<ThreadView[]>>;
  add(
    workflowId: string,
    comment: { readonly nodeId: string; readonly body: string; readonly threadId?: string },
    source: AuditSource,
  ): Promise<Result<ThreadView>>;
  /** Resolves (`resolved` true) or reopens a thread; either is idempotent. */
  setResolved(
    workflowId: string,
    threadId: string,
    resolved: boolean,
    source: AuditSource,
  ): Promise<Result<ThreadView>>;
}

type Repos = {
  readonly workflows: Pick<WorkflowRepository, 'get'>;
  readonly workflowComments: WorkflowCommentRepository;
  readonly users: Pick<UserRepository, 'get'>;
  readonly apiKeys: Pick<ApiKeyRepository, 'get'>;
  readonly members: Pick<MembersRepository, 'memberByEmail' | 'member'>;
};

// `@` then an address, after a space, an opening bracket or the start; a trailing full stop or
// comma belongs to the sentence, not the address.
const MENTION = /(?:^|[\s(])@([^\s@()<>,;:]+@[^\s@()<>,;:]+\.[^\s@()<>,;:]+)/g;

/** The addresses a body mentions, lower-cased, in order, each once. */
export function mentionedEmails(body: string): string[] {
  const found = new Set<string>();
  for (const m of body.matchAll(MENTION)) {
    const address = (m[1] ?? '').replace(/[.!?]+$/, '').toLowerCase();
    if (address !== '') found.add(address);
  }
  return [...found];
}

const notFound = <T>(id: string) => fail<T>('not_found', `Workflow ${id} not found`);
const noThread = <T>(id: string) => fail<T>('not_found', `Comment thread ${id} not found`);

export function createStepCommentService(deps: {
  readonly uow: UnitOfWork<Repos>;
}): StepCommentService {
  const { uow } = deps;

  async function emailsOf(repos: Repos, ids: Iterable<string>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of new Set(ids)) {
      const user = await repos.users.get(id);
      if (user !== null) out.set(id, user.email);
    }
    return out;
  }

  function viewOf(row: CommentRow, me: string, emails: ReadonlyMap<string, string>): CommentView {
    const myUserId = me.startsWith('user:') ? me.slice('user:'.length) : null;
    return {
      id: row.id,
      nodeId: row.nodeId,
      body: row.body,
      author: row.authorLabel,
      yours: row.author === me,
      mentions: row.mentionUserIds.flatMap((id) => {
        const email = emails.get(id);
        return email === undefined ? [] : [email];
      }),
      mentionsYou: myUserId !== null && row.mentionUserIds.includes(myUserId),
      createdAt: row.createdAt,
    };
  }

  async function threadsOf(
    repos: Repos,
    rows: readonly CommentRow[],
    me: string,
  ): Promise<ThreadView[]> {
    const emails = await emailsOf(
      repos,
      rows.flatMap((r) => r.mentionUserIds),
    );
    const replies = new Map<string, CommentView[]>();
    for (const r of rows) {
      if (r.threadId === null) continue;
      const list = replies.get(r.threadId) ?? [];
      list.push(viewOf(r, me, emails));
      replies.set(r.threadId, list);
    }
    return rows
      .filter((r) => r.threadId === null)
      .map((r) => ({
        ...viewOf(r, me, emails),
        resolvedAt: r.resolvedAt,
        resolvedBy: r.resolvedByLabel,
        replies: replies.get(r.id) ?? [],
      }));
  }

  async function threadOf(
    repos: Repos,
    workflowId: string,
    root: { readonly id: string; readonly nodeId: string },
    me: string,
  ) {
    // A thread lives on one step, so its rows are a step's list, not the whole workflow's.
    const rootId = root.id;
    const rows = await repos.workflowComments.list(workflowId, root.nodeId);
    const mine = rows.filter((r) => r.id === rootId || r.threadId === rootId);
    const [thread] = await threadsOf(repos, mine, me);
    return thread;
  }

  return {
    list: (id, nodeId, source) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(id)) === null) return notFound<ThreadView[]>(id);
        const rows = await repos.workflowComments.list(id, nodeId);
        return ok(await threadsOf(repos, rows, principalOf(source)));
      }),
    add: (id, c, source) =>
      uow.transaction(async (repos) => {
        const workflow = await repos.workflows.get(id);
        if (workflow === null) return notFound<ThreadView>(id);
        let rootId: string | null = null;
        if (c.threadId !== undefined) {
          const root = await repos.workflowComments.get(id, c.threadId);
          if (root === null || root.threadId !== null) return noThread<ThreadView>(c.threadId);
          if (root.nodeId !== c.nodeId) {
            return fail<ThreadView>(
              'invalid_request',
              `Thread ${root.id} is on step ${root.nodeId}`,
              [{ code: 'invalid_request', path: 'node_id', message: `must be ${root.nodeId}` }],
            );
          }
          rootId = root.id;
        } else if (!workflow.definition.nodes.some((n) => n.id === c.nodeId)) {
          return fail<ThreadView>('invalid_request', `Workflow ${id} has no step ${c.nodeId}`, [
            {
              code: 'invalid_request',
              path: 'node_id',
              message: 'must name a step of the saved workflow',
            },
          ]);
        }
        if ((await repos.workflowComments.count(id)) >= COMMENT_CAP) {
          return fail<ThreadView>(
            'comment_limit_reached',
            `Workflow ${id} already has ${String(COMMENT_CAP)} comments`,
          );
        }
        // Members count toward the cap, not addresses that match nobody; the lookups are bounded too.
        const mentionIds: string[] = [];
        for (const email of mentionedEmails(c.body).slice(0, MENTION_LOOKUPS)) {
          if (mentionIds.length >= MENTION_CAP) break;
          const member = await repos.members.memberByEmail(email);
          if (member !== undefined && !mentionIds.includes(member.user_id)) {
            mentionIds.push(member.user_id);
          }
        }
        const me = principalOf(source);
        const row = await repos.workflowComments.add(id, {
          id: `cmt_${randomBytes(12).toString('hex')}`,
          nodeId: c.nodeId,
          threadId: rootId,
          body: c.body,
          author: me,
          authorLabel: await actorLabel(repos, source),
          mentionUserIds: mentionIds,
        });
        const thread = await threadOf(repos, id, { id: rootId ?? row.id, nodeId: c.nodeId }, me);
        return thread === undefined ? noThread<ThreadView>(rootId ?? row.id) : ok(thread);
      }),
    setResolved: (id, threadId, resolved, source) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(id)) === null) return notFound<ThreadView>(id);
        const root = await repos.workflowComments.get(id, threadId);
        if (root === null || root.threadId !== null) return noThread<ThreadView>(threadId);
        const me = principalOf(source);
        // Already so: answer it as it is, keeping who resolved it and when.
        if ((root.resolvedAt !== null) === resolved) {
          const same = await threadOf(repos, id, root, me);
          return same === undefined ? noThread<ThreadView>(threadId) : ok(same);
        }
        const row = await repos.workflowComments.setResolved(
          id,
          threadId,
          resolved ? await actorLabel(repos, source) : null,
        );
        if (row === null) return noThread<ThreadView>(threadId);
        const thread = await threadOf(repos, id, root, me);
        return thread === undefined ? noThread<ThreadView>(threadId) : ok(thread);
      }),
  };
}
