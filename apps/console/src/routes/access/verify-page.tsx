import { useEffect, useRef, useState, type JSX } from 'react';
import { useAccessActions } from '../../hooks/use-access.js';
import { Button } from '../../components/button.js';
import { DrawnCheck } from '../../motion/drawn-check.js';
import { useEntrance } from '../../motion/use-entrance.js';
import { AccessLayout, failureText, forgetToken } from './access-shared.js';

/** The api throttles resends too; this only stops a double click sending two (REQ-721). */
export const RESEND_COOLDOWN_S = 60;

/** `#/verify?email=…`: after sign-up, "check your inbox" with a resend on a cooldown. */
export function CheckInboxPage(props: { email: string | null; fromInvite?: boolean }): JSX.Element {
  const actions = useAccessActions();
  const [wait, setWait] = useState(0);
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (wait === 0) return;
    const timer = window.setTimeout(() => {
      setWait((w) => w - 1);
    }, 1000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [wait]);

  const resend = (): void => {
    if (props.email === null || wait > 0) return;
    setWait(RESEND_COOLDOWN_S);
    setStatus('');
    actions
      .resendVerification(props.email)
      .then(() => {
        setStatus('Sent. It can take a minute to arrive.');
      })
      .catch((error: unknown) => {
        setStatus(failureText(error));
      });
  };

  return (
    <AccessLayout title="Check your inbox">
      <p>
        A link is on its way to {props.email ?? 'your email address'}. Open it to finish creating
        your account. The link works once and lasts 24 hours.
      </p>
      {props.fromInvite === true && (
        <p>After verifying, open the invite link from your email again to join.</p>
      )}
      {props.email !== null && (
        <p>
          <Button variant="secondary" aria-disabled={wait > 0} onClick={resend}>
            {wait > 0 ? `Send again in ${String(wait)} s` : 'Send the link again'}
          </Button>
        </p>
      )}
      <p aria-live="polite">{status}</p>
      <p>
        Wrong address? <a href="#/signup">Start again</a>
      </p>
    </AccessLayout>
  );
}

/** `#/verify?token=…`: the emailed link lands here and spends its token once. */
export function VerifyTokenPage(props: { token: string }): JSX.Element {
  const actions = useAccessActions();
  const [state, setState] = useState<
    { kind: 'busy' } | { kind: 'done' } | { kind: 'failed'; text: string }
  >({ kind: 'busy' });
  // StrictMode mounts twice in dev; a second POST would find the token used.
  const sent = useRef(false);
  const doneEntrance = useEntrance();

  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    forgetToken('/verify');
    actions
      .verifyEmail(props.token)
      .then(() => {
        setState({ kind: 'done' });
      })
      .catch((error: unknown) => {
        setState({ kind: 'failed', text: failureText(error) });
      });
  }, [actions, props.token]);

  if (state.kind === 'busy') {
    return (
      <AccessLayout title="Confirming your email">
        <p role="status">Confirming...</p>
      </AccessLayout>
    );
  }
  if (state.kind === 'done') {
    return (
      <AccessLayout title="Email confirmed">
        <div ref={doneEntrance} className="grid gap-3">
          <p role="status" className="m-0 flex items-center gap-2">
            <DrawnCheck />
            <span>Your account is ready.</span>
          </p>
          <p className="m-0">
            <a href="#/sign-in">Sign in to Relay</a>
          </p>
        </div>
      </AccessLayout>
    );
  }
  return (
    <AccessLayout title="That link didn't work">
      <p role="alert">{state.text}</p>
      <p>
        <a href="#/signup">Sign up again</a> to get a new link, or <a href="#/sign-in">sign in</a>.
      </p>
    </AccessLayout>
  );
}
