import type { JSX } from 'react';
import type { Run } from '@relay/contract';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { useApprovalReceipts } from '../hooks/use-approval-receipts.js';
import { useMembers } from '../hooks/use-members.js';
import { ErrorBanner } from './error-banner.js';
import { IdCell } from './id-cell.js';
import { Loading } from './loading.js';
import { Time } from './time.js';

const CELL = 'px-2 py-1 text-left align-top';

const VIA: Record<string, string> = {
  api_key: 'API key',
  session: 'Console',
  slack: 'Slack',
  teams: 'Teams',
};

/** A member's email when the roster has it, with the user id as its hover; else the id. */
function DecidedBy(props: { id: string; email: string | undefined }): JSX.Element {
  if (props.email === undefined)
    return <td className={`${CELL} font-mono text-xs break-all`}>{props.id}</td>;
  return (
    <td className={`${CELL} break-all`} title={props.id}>
      {props.email}
    </td>
  );
}

/**
 * The run's approval receipts (REQ-383): each decision as a link of the hash chain, with the
 * api's verdict on the chain (the console doesn't recompute it). Only for a run with a gate, so
 * other runs make no call.
 */
export function ApprovalReceipts(props: { run: Run; enabled: boolean }): JSX.Element | null {
  const { run } = props;
  const shown = props.enabled && run.steps.some((s) => s.approval_id !== null);
  const chain = useApprovalReceipts(run, shown);
  // Only admins and owners can read the roster (REQ-435); anyone else sees the user id.
  const role = useWorkspaceRole();
  const roster = useMembers(shown && (role === 'admin' || role === 'owner'));
  const emailOf = new Map((roster.data?.members ?? []).map((m) => [m.user_id, m.email]));
  if (!shown) return null;
  return (
    <section aria-labelledby="approval-receipts-title" className="grid gap-2">
      <h2 id="approval-receipts-title" className="m-0 text-base">
        Approval receipts
      </h2>
      {chain.isPending && <Loading />}
      {chain.isError && <ErrorBanner error={chain.error} />}
      {chain.data !== undefined && chain.data.receipts.length === 0 && (
        // A gate decided before the flag was on has no receipt, so this can't say "no decisions".
        <p className="m-0 text-sm text-fg-muted">No receipts recorded for this run.</p>
      )}
      {chain.data !== undefined && chain.data.receipts.length > 0 && (
        <>
          <p className="m-0 text-sm">
            {chain.data.chain_consistent ? (
              <strong className="text-success-text">Chain consistent</strong>
            ) : (
              <strong className="text-danger-text">
                {chain.data.broken_at === null
                  ? 'Chain broken'
                  : `Chain broken at link ${String(chain.data.broken_at)}`}
              </strong>
            )}
          </p>
          <div className="overflow-x-auto">
            <table aria-label="Approval receipt chain" className="w-full text-sm">
              <thead>
                <tr>
                  <th scope="col" className={CELL}>
                    Link
                  </th>
                  <th scope="col" className={CELL}>
                    Gate
                  </th>
                  <th scope="col" className={CELL}>
                    Decision
                  </th>
                  <th scope="col" className={CELL}>
                    Decided by
                  </th>
                  <th scope="col" className={CELL}>
                    Via
                  </th>
                  <th scope="col" className={CELL}>
                    Decided at
                  </th>
                  <th scope="col" className={CELL}>
                    Context
                  </th>
                  <th scope="col" className={CELL}>
                    Receipt
                  </th>
                </tr>
              </thead>
              <tbody>
                {chain.data.receipts.map((r) => (
                  <tr key={r.chain_index}>
                    <td className={CELL}>{r.chain_index}</td>
                    <td className={`${CELL} font-mono text-xs`}>
                      {r.node_id}, step {r.step_seq}
                    </td>
                    <td className={CELL}>{r.decision === 'approved' ? 'Approved' : 'Rejected'}</td>
                    <DecidedBy id={r.decided_by} email={emailOf.get(r.decided_by)} />
                    <td className={CELL}>
                      {r.decided_via === null ? 'System' : (VIA[r.decided_via] ?? r.decided_via)}
                    </td>
                    <td className={CELL}>
                      <Time value={r.decided_at} />
                    </td>
                    <td className={CELL}>{r.context_verified ? 'Matched' : 'Not sent'}</td>
                    <td className={`${CELL} text-xs`}>
                      <IdCell
                        id={r.receipt_sha256}
                        copyLabel={`Copy receipt hash, link ${String(r.chain_index)}`}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
