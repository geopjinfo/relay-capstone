import { useEffect, useState, type JSX } from 'react';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { useSignInOptions } from '../../hooks/use-access.js';
import { AccessLayout, hashParams } from './access-shared.js';
import { InvitePage } from './invite-page.js';
import { ResetConfirmPage, ResetRequestPage } from './reset-page.js';
import { SignupPage } from './signup-page.js';
import { CheckInboxPage, VerifyTokenPage } from './verify-page.js';

/** The signed-out v3 addresses (REQ-720..723, REQ-732), outside the router and the sign-in gate. */
export const ACCESS_HASH = /^#\/(signup|verify|reset|invite\/[^/?]+)\/?(\?.*)?$/;

export type AccessRoute =
  | { name: 'signup'; invite: string | null }
  | { name: 'check_inbox'; email: string | null }
  | { name: 'verify'; token: string }
  | { name: 'reset_request' }
  | { name: 'reset_confirm'; token: string }
  | { name: 'invite'; token: string };

export function parseAccessHash(hash: string): AccessRoute | null {
  const match = ACCESS_HASH.exec(hash);
  if (match === null) return null;
  const head = match[1] ?? '';
  const params = hashParams(hash);
  const token = params.get('token');
  if (head === 'signup') return { name: 'signup', invite: params.get('invite') };
  if (head === 'verify')
    return token === null
      ? { name: 'check_inbox', email: params.get('email') }
      : { name: 'verify', token };
  if (head === 'reset')
    return token === null ? { name: 'reset_request' } : { name: 'reset_confirm', token };
  try {
    return { name: 'invite', token: decodeURIComponent(head.slice('invite/'.length)) };
  } catch {
    return null;
  }
}

function Signup(props: { invite: string | null }): JSX.Element {
  const [sentTo, setSentTo] = useState<string | null>(null);
  const options = useSignInOptions();
  if (sentTo !== null) return <CheckInboxPage email={sentTo} />;
  if (options.isPending) return <Loading />;
  if (options.isError) {
    return (
      <AccessLayout title="Create your Relay account">
        <ErrorBanner error={options.error} onRetry={() => void options.refetch()} />
      </AccessLayout>
    );
  }
  // An invite opens sign-up even where the install is otherwise invite only.
  if (options.data === null || (!options.data.signup && props.invite === null)) {
    return (
      <AccessLayout title="Sign-up isn't open here">
        <p>This Relay joins people by invite. Ask an administrator to invite you.</p>
        <p>
          <a href="#/sign-in">Sign in</a>
        </p>
      </AccessLayout>
    );
  }
  return <SignupPage options={options.data} inviteToken={props.invite} onSent={setSentTo} />;
}

function Page(props: { route: AccessRoute }): JSX.Element {
  const { route } = props;
  switch (route.name) {
    case 'signup':
      return <Signup invite={route.invite} />;
    case 'check_inbox':
      return <CheckInboxPage email={route.email} />;
    case 'verify':
      return <VerifyTokenPage token={route.token} />;
    case 'reset_request':
      return <ResetRequestPage />;
    case 'reset_confirm':
      return <ResetConfirmPage token={route.token} />;
    case 'invite':
      return <InvitePage token={route.token} />;
  }
}

/**
 * One page per signed-out address. The route follows `hashchange` only, so a page dropping its
 * token with `replaceState` keeps showing the page it opened as.
 */
export default function AccessPages(): JSX.Element {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    // The event's own URL, not location: a page may have dropped its token since it fired.
    const follow = (event: HashChangeEvent): void => {
      setHash(new URL(event.newURL).hash);
    };
    window.addEventListener('hashchange', follow);
    return () => {
      window.removeEventListener('hashchange', follow);
    };
  }, []);
  const route = parseAccessHash(hash);
  if (route === null) {
    return (
      <AccessLayout title="Page not found">
        <p>
          <a href="#/sign-in">Sign in</a>
        </p>
      </AccessLayout>
    );
  }
  return <Page key={hash} route={route} />;
}
