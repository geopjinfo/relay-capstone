import { useEffect, useState, type JSX } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { Button, buttonClass } from '../../components/button.js';
import { Loading } from '../../components/loading.js';
import { Time } from '../../components/time.js';
import { useAccessActions, useInvitePreview } from '../../hooks/use-access.js';
import { rememberInvite } from '../../app/pending-invite.js';
import { DrawnCheck } from '../../motion/drawn-check.js';
import { useEntrance } from '../../motion/use-entrance.js';
import {
  AccessLayout,
  failureText,
  forgetToken,
  holdInvite,
  FailureLine,
} from './access-shared.js';

const ORG_ROLE_NAMES = { owner: 'Owner', admin: 'Admin', member: 'Member' } as const;

/**
 * `#/invite/{token}` (REQ-732): who invited you, to which org and with which roles. An existing
 * account accepts while signed in; a new person signs up from here and gets no personal org.
 */
export function InvitePage(props: { token: string }): JSX.Element {
  const actions = useAccessActions();
  const preview = useInvitePreview(props.token);
  const [state, setState] = useState<'idle' | 'busy' | 'joined' | 'needs_sign_in'>('idle');
  const [failure, setFailure] = useState<string | null>(null);
  const joinedEntrance = useEntrance();

  // The token stays in this page's memory; the address bar and history keep only #/invite.
  useEffect(() => {
    forgetToken('/invite');
  }, []);

  if (preview.isPending) return <Loading />;
  if (preview.isError) {
    const gone = preview.error instanceof ApiError && preview.error.status === 404;
    return (
      <AccessLayout title="This invite can't be used">
        <p role="alert">
          {gone
            ? 'It has expired, was revoked or was already accepted. Ask the person who invited you for a new one.'
            : failureText(preview.error)}
        </p>
      </AccessLayout>
    );
  }
  const invite = preview.data;

  const accept = (): void => {
    if (state === 'busy') return;
    setState('busy');
    setFailure(null);
    actions
      .acceptInvite(props.token)
      .then(() => {
        setState('joined');
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) {
          rememberInvite(props.token);
          setState('needs_sign_in');
          return;
        }
        setFailure(failureText(error));
        setState('idle');
      });
  };

  if (state === 'joined') {
    return (
      <AccessLayout title={`You joined ${invite.org_name}`}>
        <div ref={joinedEntrance} className="grid gap-3">
          <p role="status" className="m-0 flex items-center gap-2">
            <DrawnCheck />
            <span>Pick it from the organization menu at the top of the console.</span>
          </p>
          <p className="m-0">
            <a href="#/">Open Relay</a>
          </p>
        </div>
      </AccessLayout>
    );
  }

  return (
    <AccessLayout title={`Join ${invite.org_name} on Relay`}>
      <p>
        {invite.invited_by} invited {invite.email} as{' '}
        {ORG_ROLE_NAMES[invite.org_role].toLowerCase()}.
      </p>
      {invite.workspaces.length > 0 && (
        <table>
          <caption className="text-left">Workspaces</caption>
          <thead>
            <tr>
              <th scope="col">Workspace</th>
              <th scope="col">Role</th>
            </tr>
          </thead>
          <tbody>
            {invite.workspaces.map((ws) => (
              <tr key={ws.name}>
                <td>{ws.name}</td>
                <td>{ws.role}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="text-sm text-fg-muted">
        This invite expires on <Time value={invite.expires_at} />.
      </p>
      <FailureLine text={failure} />
      {state === 'needs_sign_in' && (
        <p role="alert">
          Sign in as {invite.email} first. After signing in, this invite opens again.
        </p>
      )}
      {/* The preview doesn't say whether the email has an account, so both ways are offered. */}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" aria-disabled={state === 'busy'} onClick={accept}>
          {state === 'busy' ? 'Joining...' : 'Accept invite'}
        </Button>
        <a
          className={buttonClass('secondary')}
          href="#/signup"
          onClick={() => {
            holdInvite(props.token);
          }}
        >
          Create an account to join
        </a>
      </div>
      <p className="text-sm text-fg-muted">
        Accepting needs you signed in as {invite.email}.{' '}
        <a
          href="#/sign-in"
          onClick={() => {
            rememberInvite(props.token);
          }}
        >
          Sign in
        </a>
      </p>
    </AccessLayout>
  );
}
