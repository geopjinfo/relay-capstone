import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { TeamsLink, TeamsLinkPreview } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Skeleton } from '../components/skeleton.js';
import { Time } from '../components/time.js';
import { useLinkTeams, useTeamsLinkPreview } from '../hooks/use-teams-link.js';

const TITLE = 'Link your Teams account';
const FACT = 'flex flex-wrap items-baseline gap-x-2';
const TERM = 'text-sm text-fg-muted';
const NOTE = 'm-0 rounded-control border p-3';

/** A code the api doesn't know, already spent, expired or malformed: the same advice for each. */
const isDeadCode = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 400 || error.status === 422);

/** No /teams routes: the api runs without RELAY_TEAMS_APPROVALS. */
const isOff = (error: unknown): boolean => error instanceof ApiError && error.status === 404;

function Frame(props: { children: ReactNode; focusKey: string }): JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  // Each new state of the page starts at its heading, so a screen reader hears what changed.
  useEffect(() => {
    heading.current?.focus();
  }, [props.focusKey]);
  return (
    <section aria-labelledby="teams-link-title" className="mx-auto grid max-w-xl gap-4">
      <h1 id="teams-link-title" ref={heading} tabIndex={-1} className="m-0 text-xl">
        {TITLE}
      </h1>
      {props.children}
    </section>
  );
}

function DeadCode(props: { focusKey: string }): JSX.Element {
  return (
    <Frame focusKey={props.focusKey}>
      <p role="alert" className="m-0">
        This link is unknown, already used or expired. Press Approve or Reject on the card in Teams
        again, and Relay gives you a new link.
      </p>
      <a href={hrefFor({ name: 'overview' })}>Go to the overview</a>
    </Frame>
  );
}

function Linked(props: { link: TeamsLink; shown: TeamsLinkPreview }): JSX.Element {
  return (
    <Frame focusKey="linked">
      <p role="status" className="m-0">
        Linked. Approve and Reject in Teams as {props.shown.user_name} now decide as you, with your
        role on each workflow.
      </p>
      <p className="m-0 text-sm text-fg-muted">
        Teams user {props.link.aad_object_id} in tenant {props.link.tenant_id}, linked{' '}
        <Time value={props.link.linked_at} />.
      </p>
      <a href={hrefFor({ name: 'approvals' })}>Go to the approvals inbox</a>
    </Frame>
  );
}

/**
 * `#/link/teams/{code}` (REQ-462 part three, D-1359): where the link on an unlinked Teams user's
 * card lands. As for Slack (D-1354), it shows whose Teams account the code would link and asks
 * the signed-in person to confirm it is theirs before spending it, and the confirm names the
 * account shown, so the api refuses a code for any other.
 */
export function TeamsLinkPage(props: { code: string }): JSX.Element {
  const preview = useTeamsLinkPreview(props.code);
  const link = useLinkTeams(props.code);
  const [sentFor, setSentFor] = useState<TeamsLinkPreview | null>(null);

  if (link.isSuccess && sentFor !== null) return <Linked link={link.data} shown={sentFor} />;
  if (link.isError && isDeadCode(link.error)) return <DeadCode focusKey="link-refused" />;
  if (preview.isPending) return <Skeleton label="Checking the link..." rows={3} />;
  if (preview.isError) {
    if (isDeadCode(preview.error)) return <DeadCode focusKey="preview-refused" />;
    if (isOff(preview.error)) {
      return (
        <Frame focusKey="off">
          <p className="m-0">
            Teams approvals aren’t turned on for this Relay, so there is nothing to link. Ask an
            admin.
          </p>
        </Frame>
      );
    }
    return (
      <Frame focusKey="preview-error">
        <ErrorBanner
          error={preview.error}
          onRetry={() => {
            void preview.refetch();
          }}
        />
      </Frame>
    );
  }

  const shown = preview.data;
  return (
    <Frame focusKey="preview">
      <p className="m-0">
        This connects a Teams account to your Relay account. Its Approve and Reject presses will
        then decide as you.
      </p>
      <ul aria-label="Teams account" className="m-0 grid list-none gap-1 p-0">
        <li className={FACT}>
          <span className={TERM}>Teams user</span>
          <span>{shown.user_name}</span>
          <span className="text-sm text-fg-muted">({shown.aad_object_id})</span>
        </li>
        <li className={FACT}>
          <span className={TERM}>Microsoft tenant</span>
          <span>{shown.tenant_id}</span>
        </li>
        <li className={FACT}>
          <span className={TERM}>Link expires</span>
          <Time value={shown.expires_at} />
        </li>
      </ul>
      <p className={`${NOTE} border-warning-solid bg-warning-subtle`}>
        Only link your own Teams account. If someone sent you this link, don’t use it: their Teams
        presses would approve and reject as you.
      </p>
      {link.isError && <ErrorBanner error={link.error} />}
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={link.isPending}
          onClick={() => {
            if (link.isPending) return;
            setSentFor(shown);
            link.mutate(shown);
          }}
        >
          {link.isPending ? 'Linking...' : 'Link this Teams account'}
        </Button>
        <a href={hrefFor({ name: 'overview' })} className="self-center">
          Not mine, cancel
        </a>
      </div>
    </Frame>
  );
}
