import { useId, useRef, useState, type JSX } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ConfirmDialog, type ConfirmCopy } from '../../components/confirm-dialog.js';
import { EmptyState } from '../../components/empty-state.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { Time } from '../../components/time.js';
import { useToast } from '../../components/toaster.js';
import { useSupportAccess, type SupportAccessChange } from '../../hooks/use-support-access.js';
import { SETTINGS_INPUT, SETTINGS_LABEL } from '../settings-controls.js';
import { Panel, PANEL_PAD } from '../../components/panel.js';

export const SUPPORT_ACCESS_SINGLE =
  'Support access needs a Relay install that hosts many organizations.';

/** The longest grant, as the contract's `SUPPORT_GRANT_MAX_HOURS` (D-2193): 7 days. */
export const MAX_HOURS = 168;

/** Why typed hours can't be granted, or null when they can (the contract's 1 to 168). */
export function hoursProblem(text: string): string | null {
  const trimmed = text.trim();
  const n = Number(trimmed);
  if (!/^[0-9]+$/.test(trimmed) || n < 1 || n > MAX_HOURS)
    return `Enter a whole number of hours from 1 to ${String(MAX_HOURS)} (7 days).`;
  return null;
}

function hoursText(hours: number): string {
  if (hours % 24 === 0) return hours === 24 ? '1 day' : `${String(hours / 24)} days`;
  return hours === 1 ? '1 hour' : `${String(hours)} hours`;
}

/**
 * Admin > Access > Support access (REQ-781): an org owner or admin lets the platform operator
 * read this org's workflow and run metadata for a while, sees the grants in force and ends one.
 */
export function SupportAccessPage(): JSX.Element {
  const { grants, change } = useSupportAccess();
  const toast = useToast();
  const hoursId = useId();
  const grantsHeading = useRef<HTMLHeadingElement>(null);
  const [hours, setHours] = useState('24');
  const [tried, setTried] = useState(false);
  const [confirm, setConfirm] = useState<{ copy: ConfirmCopy; change: SupportAccessChange } | null>(
    null,
  );
  const problem = hoursProblem(hours);
  const shown = tried ? problem : null;

  if (grants.isPending) return <Loading />;
  if (grants.error instanceof ApiError && grants.error.status === 403)
    return <p>Only organization owners and admins can grant support access.</p>;
  if (grants.isError)
    return <ErrorBanner error={grants.error} onRetry={() => void grants.refetch()} />;
  if (grants.data === null) return <p>{SUPPORT_ACCESS_SINGLE}</p>;

  const run = (c: SupportAccessChange): void => {
    change.mutate(c, {
      onSuccess: () => {
        if (c.kind === 'grant') setTried(false);
        // The revoked row and its button are gone, so focus lands on the list it left.
        else grantsHeading.current?.focus();
        toast({
          title: c.kind === 'grant' ? 'Support access granted.' : 'Support access revoked.',
          tone: 'success',
        });
      },
    });
  };

  return (
    <div className="grid gap-5">
      <p className="m-0 text-sm text-fg-muted">
        Let the platform operator read this organization&apos;s workflows, recent runs and run steps
        while they help you. They see names, states, times and error messages, never inputs,
        outputs, definitions, secrets or members, and can change nothing. Every read is recorded in
        the audit log.
      </p>
      <Panel titleId="support-grant" title="Grant support access">
        <form
          noValidate
          aria-label="Grant support access"
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setTried(true);
            if (problem !== null) {
              document.getElementById(hoursId)?.focus();
              return;
            }
            const n = Number(hours.trim());
            setConfirm({
              copy: {
                title: `Grant support access for ${hoursText(n)}?`,
                description:
                  'The platform operator can read workflow and run metadata in every workspace of this organization until it ends or you revoke it.',
                confirm: 'Grant access',
              },
              change: { kind: 'grant', hours: n },
            });
          }}
        >
          <label htmlFor={hoursId} className={SETTINGS_LABEL}>
            Hours
            <input
              id={hoursId}
              inputMode="numeric"
              className={SETTINGS_INPUT}
              value={hours}
              aria-invalid={shown !== null}
              aria-describedby={`${hoursId}-hint`}
              onChange={(e) => {
                setHours(e.currentTarget.value);
              }}
            />
          </label>
          <p
            id={`${hoursId}-hint`}
            className={`m-0 text-sm ${shown === null ? 'text-fg-muted' : 'text-danger-text'}`}
          >
            {shown ?? 'From 1 hour to 168 hours (7 days). It ends by itself.'}
          </p>
          <div>
            <Button type="submit" variant="primary" disabled={change.isPending}>
              Grant support access
            </Button>
          </div>
        </form>
      </Panel>
      {change.error !== null && <ErrorBanner error={change.error} />}
      <Panel titleId="support-grants" title="Active grants" titleRef={grantsHeading} flush>
        {grants.data.grants.length === 0 ? (
          <div className={PANEL_PAD}>
            <EmptyState title="No active grants">
              <p>The platform operator can&apos;t read anything in this organization.</p>
            </EmptyState>
          </div>
        ) : (
          <div className="table-scroll" role="region" aria-label="Active grants table" tabIndex={0}>
            <table className="w-full border-collapse text-left">
              <thead>
                <tr>
                  <th scope="col">Granted</th>
                  <th scope="col">Ends</th>
                  <th scope="col">Granted by</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {grants.data.grants.map((grant) => (
                  <tr key={grant.id} className="border-t border-border">
                    <th scope="row" className="py-2 pr-3 font-normal">
                      <Time value={grant.created_at} />
                    </th>
                    <td className="py-2 pr-3">
                      <Time value={grant.expires_at} />
                    </td>
                    <td className="py-2 pr-3 font-mono text-sm">{grant.granted_by}</td>
                    <td className="py-2">
                      <Button
                        variant="secondary"
                        disabled={change.isPending}
                        onClick={() => {
                          setConfirm({
                            copy: {
                              title: 'Revoke support access?',
                              description:
                                'The platform operator’s next read is refused. Reads already made stay in the audit log.',
                              confirm: 'Revoke access',
                              destructive: true,
                            },
                            change: { kind: 'revoke', id: grant.id },
                          });
                        }}
                      >
                        Revoke<span className="sr-only"> the grant ending {grant.expires_at}</span>
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <ConfirmDialog
        copy={confirm?.copy ?? null}
        onCancel={() => {
          setConfirm(null);
        }}
        onConfirm={() => {
          if (confirm !== null) run(confirm.change);
          setConfirm(null);
        }}
      />
    </div>
  );
}
