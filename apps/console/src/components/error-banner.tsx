import type { JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { Button } from './button.js';

const PANEL = 'my-2 rounded-control border border-danger-solid';

// The api's 403 for an account that must turn on TOTP before using a shared org (REQ-725).
// TODO: match only the code once the api sends `totp_enrolment_required` instead of `forbidden`.
const ACCOUNT_TOTP_MESSAGE =
  'Someone else is in an org you belong to, so turn on TOTP on your account page first.';

/** A 403 the user can fix on the Account page, so the banner links there. */
export function needsAccountTotp(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 403 &&
    (error.code === 'totp_enrolment_required' || error.message === ACCOUNT_TOTP_MESSAGE)
  );
}

/**
 * Shows the contract message and code plus the request id to find the api log line (REQ-037,
 * REQ-050). With `onRetry` it also offers "Try again" (REQ-242).
 */
export function ErrorBanner(props: { error: unknown; onRetry?: () => void }): JSX.Element {
  const { error } = props;
  const retry =
    props.onRetry === undefined ? null : (
      <Button variant="secondary" className="mt-2" onClick={props.onRetry}>
        Try again
      </Button>
    );
  if (!(error instanceof ApiError)) {
    return (
      <div role="alert" className={PANEL}>
        <p>
          This part of the page couldn't load: the console hit an error it didn't expect.
          {props.onRetry === undefined && ' Reload the page to try again.'}
        </p>
        {retry}
      </div>
    );
  }
  return (
    <div role="alert" className={PANEL}>
      <p>{error.message}</p>
      {needsAccountTotp(error) && (
        <p>
          <a href="#/settings/account">Open your account page</a> to turn on two-step sign-in.
        </p>
      )}
      <p>
        {error.code !== null && (
          <>
            Code <code>{error.code}</code>
            {error.status !== null && <> (HTTP {error.status})</>}.{' '}
          </>
        )}
        {error.code === null && error.status !== null && <>HTTP {error.status}. </>}
        Request id <code>{error.requestId}</code>
      </p>
      {retry}
    </div>
  );
}
