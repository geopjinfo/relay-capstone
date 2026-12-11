import { randomUUID } from 'node:crypto';
import { ACCOUNT_EXPORT_EVERY_SECONDS } from '@relay/contract';
import type {
  AccountExportRepository,
  AccountExportSummary,
  AccountRepository,
  AuditRepository,
  EmailOutboxRepository,
  UnitOfWork,
} from '@relay/db';
import { renderAccountEmail } from '../lib/account-email-templates.js';
import { authSource, NO_TRAIL, type AuthTrail } from './auth-audit.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface AccountExportRepositories {
  readonly exports: AccountExportRepository;
  readonly account: Pick<AccountRepository, 'profile'>;
  readonly outbox: Pick<EmailOutboxRepository, 'enqueue'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export type { AccountExportSummary };

export interface CreatedExport extends AccountExportSummary {
  readonly emailed: boolean;
}

export interface AccountExportService {
  create(userId: string, trail?: AuthTrail): Promise<Result<CreatedExport>>;
  list(userId: string): Promise<Result<readonly AccountExportSummary[]>>;
  /** The export's JSON text and a file name for it; 404 for anyone else's or a lapsed one. */
  download(
    userId: string,
    id: string,
    trail?: AuthTrail,
  ): Promise<Result<{ text: string; fileName: string }>>;
  /** Deletes lapsed exports in batches; how many went. */
  purge(): Promise<number>;
}

const PURGE_BATCH = 500;

const GONE = 'No active session';
const NOT_FOUND = 'No such export, or it has expired';

/**
 * Export my data (REQ-726 part three, D-2407). The owner's function builds the whole file in one
 * transaction, so the person waits a moment instead of polling; the emailed notice goes in the
 * same transaction through the outbox, so a rollback sends nothing.
 */
export function createAccountExportService(deps: {
  readonly uow: UnitOfWork<AccountExportRepositories>;
  /** Where the ready notice links to; null where account email isn't set up (no email sent). */
  readonly mail: { readonly publicUrl: string; readonly product: string } | null;
  readonly now?: () => number;
}): AccountExportService {
  const now = deps.now ?? Date.now;
  return {
    async create(userId, trail = NO_TRAIL) {
      const id = `exp_${randomUUID()}`;
      return deps.uow.transaction(async ({ exports, account, outbox, audit }) => {
        const outcome = await exports.create(userId, id);
        if (outcome === 'not_found') return fail<CreatedExport>('unauthorized', GONE);
        if (outcome === 'too_soon') {
          const newest = (await exports.list(userId))[0];
          const wait =
            newest === undefined
              ? ACCOUNT_EXPORT_EVERY_SECONDS
              : Math.ceil(
                  (newest.createdAt.getTime() + ACCOUNT_EXPORT_EVERY_SECONDS * 1000 - now()) / 1000,
                );
          return {
            ok: false,
            error: {
              code: 'rate_limited',
              message: 'You can export your data once an hour; download the last one instead',
              retryAfterSeconds: Math.min(Math.max(wait, 1), ACCOUNT_EXPORT_EVERY_SECONDS),
            },
          };
        }
        const made = (await exports.list(userId)).find((e) => e.id === id);
        if (made === undefined) throw new Error('the export just made is not listed');
        let emailed = false;
        const profile = deps.mail === null ? null : await account.profile(userId);
        if (deps.mail !== null && profile !== null) {
          const mail = renderAccountEmail(
            { template: 'data_export', exportId: id, expiresAt: made.expiresAt },
            deps.mail,
          );
          await outbox.enqueue({
            id: `eml_${randomUUID()}`,
            template: 'data_export',
            to: profile.email,
            subject: mail.subject,
            text: mail.text,
            html: mail.html,
          });
          emailed = true;
        }
        await recordAudit(audit, authSource(trail, userId), {
          area: 'auth',
          action: 'account_data_exported',
          targetType: 'user',
          targetId: userId,
          summary: { export_id: id, bytes: made.bytes, emailed },
        });
        return ok({ ...made, emailed });
      });
    },

    async list(userId) {
      return deps.uow.transaction(async ({ exports }) => ok(await exports.list(userId)));
    },

    async download(userId, id, trail = NO_TRAIL) {
      return deps.uow.transaction(async ({ exports, audit }) => {
        const doc = await exports.document(userId, id);
        if (doc === null) return fail<{ text: string; fileName: string }>('not_found', NOT_FOUND);
        // The moment the data leaves Relay, so it leaves a record of when and from where.
        await recordAudit(audit, authSource(trail, userId), {
          area: 'auth',
          action: 'account_data_downloaded',
          targetType: 'user',
          targetId: userId,
          summary: { export_id: id, bytes: Buffer.byteLength(doc.text, 'utf8') },
        });
        const day = doc.createdAt.toISOString().slice(0, 10);
        return ok({ text: doc.text, fileName: `relay-account-export-${day}.json` });
      });
    },

    async purge() {
      let total = 0;
      for (;;) {
        const n = await deps.uow.transaction(async ({ exports }) =>
          ok(await exports.purgeLapsed(PURGE_BATCH)),
        );
        if (!n.ok) return total;
        total += n.value;
        if (n.value < PURGE_BATCH) return total;
      }
    },
  };
}

/**
 * Runs each account sweep even when another fails, and reports every failure: one failure is
 * thrown as is, several together as an AggregateError.
 */
export async function runAccountSweeps(
  sweeps: readonly (() => Promise<number>)[],
): Promise<number> {
  const results = await Promise.allSettled(sweeps.map((sweep) => sweep()));
  const errors: unknown[] = [];
  let total = 0;
  for (const r of results) {
    if (r.status === 'fulfilled') total += r.value;
    else errors.push(r.reason);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'account sweeps failed');
  return total;
}
