import type { JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { Button } from './button.js';

const PANEL = 'my-2 rounded-control border border-danger-solid';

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
