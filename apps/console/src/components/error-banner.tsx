import type { JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';

/** Shows the contract message and code plus the request id to find the api log line (REQ-037, REQ-050). */
export function ErrorBanner(props: { error: unknown }): JSX.Element {
  const { error } = props;
  if (!(error instanceof ApiError)) {
    return (
      <div role="alert">
        <p>Something went wrong in the console. Reload the page to try again.</p>
      </div>
    );
  }
  return (
    <div role="alert">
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
    </div>
  );
}
