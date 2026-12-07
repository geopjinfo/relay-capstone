import { useEffect, useRef, useState, type JSX } from 'react';
import { Button } from '../components/button.js';
import { ConfirmDialog, type ConfirmCopy } from '../components/confirm-dialog.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { useConsentConnections, type ConsentConnection } from '../hooks/use-consent-connections.js';

/** Where the provider sent the person back to: `?connection=…&consent=…` (REQ-466 part three). */
export interface ConsentReturn {
  readonly connection?: string | undefined;
  readonly consent?: string | undefined;
}

// A Map, so an outcome such as `valueOf` from a hand-made address finds nothing.
const OUTCOMES = new Map<string, (name: string) => string>(
  Object.entries({
    granted: (name: string) =>
      `Connected ${name}. Steps that use it can now send with this sign-in.`,
    consent_denied: (name: string) => `The provider declined, so ${name} is not connected.`,
    consent_state_mismatch: () =>
      'That sign-in expired or was started in another tab. Press Connect to start again.',
    consent_version_changed: (name: string) =>
      `${name} changed during the sign-in. Press Connect to sign in to the new version.`,
    consent_exchange_failed: (name: string) =>
      `The provider turned down the sign-in for ${name}. Check its client id and secret, then press Connect again.`,
    consent_unavailable: () =>
      'Relay can’t finish sign-ins right now. If this keeps happening, ask an operator to check Relay’s public address.',
  }),
);

/** The sentence for an outcome the callback reported, or null for one it never sends. */
export function consentOutcome(back: ConsentReturn): string | null {
  if (back.consent === undefined) return null;
  const say = OUTCOMES.get(back.consent);
  return say === undefined ? null : say(back.connection ?? 'The connection');
}

function consentLabel(c: ConsentConnection): string {
  if (c.status === 'disabled') return 'Disabled';
  switch (c.consent.status) {
    case 'granted':
      return 'Connected';
    case 'none':
      return 'Not connected';
    case 'revoked':
      return c.consent.reason === 'disconnected'
        ? 'Disconnected'
        : c.consent.reason === 'expired'
          ? 'Sign-in ran out'
          : 'Provider ended the sign-in';
  }
}

function disconnectCopy(name: string): ConfirmCopy {
  return {
    title: `Disconnect ${name}?`,
    description:
      'Relay forgets its tokens for this connection, and steps that use it fail until someone ' +
      'connects it again. The provider still lists Relay as allowed until it is removed there.',
    confirm: 'Disconnect',
    dismiss: 'Keep connected',
    destructive: true,
  };
}

/**
 * The connections a person signs in to, each with Connect or Disconnect (REQ-466 part three).
 * Connect sends the browser to the provider; the api brings it back here with the outcome.
 */
export function ConsentConnections(props: { back: ConsentReturn }): JSX.Element {
  const { list, connect, disconnect } = useConsentConnections(true);
  const [asking, setAsking] = useState<string | null>(null);
  // The sentence from the provider's return describes that moment only: any action here ends it.
  const [acted, setActed] = useState(false);
  const outcome = acted ? null : consentOutcome(props.back);
  // Disconnect swaps its button for Connect; focus follows to the new button (REQ-041).
  const listRef = useRef<HTMLUListElement>(null);
  const [focusRow, setFocusRow] = useState<string | null>(null);
  useEffect(() => {
    if (focusRow === null) return;
    const button = [...(listRef.current?.querySelectorAll('button') ?? [])].find(
      (b) => b.dataset['connection'] === focusRow && b.dataset['action'] === 'connect',
    );
    // Once the list has settled without that button, stop waiting so focus never jumps later.
    if (button !== undefined) button.focus();
    if (button !== undefined || !list.isFetching) setFocusRow(null);
  }, [focusRow, list.data, list.isFetching]);
  return (
    <section aria-labelledby="consent-title" className="grid gap-2">
      <h2 id="consent-title" className="m-0 text-base">
        Sign-in connections
      </h2>
      <p className="m-0 text-sm text-fg-muted">
        Connections that act as a person: an admin signs in to the provider, and steps that name the
        connection send with that sign-in.
      </p>
      {outcome !== null && (
        <p role="status" className="m-0 rounded-control border border-border bg-surface p-2">
          {outcome}
        </p>
      )}
      {connect.isError && <ErrorBanner error={connect.error} />}
      {disconnect.isError && <ErrorBanner error={disconnect.error} />}
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <ErrorBanner error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.length === 0 ? (
        <p className="m-0">
          No sign-in connections yet. Admins add one through the API with the type
          oauth2_authorization_code.
        </p>
      ) : (
        <ul ref={listRef} className="m-0 grid list-none gap-2 p-0" role="list">
          {list.data.map((c) => {
            const connected = c.consent.status === 'granted';
            return (
              <li
                key={c.name}
                className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-surface p-2"
              >
                <span>
                  <span className="font-mono wrap-anywhere">{c.name}</span>{' '}
                  <span className="text-sm text-fg-muted">{consentLabel(c)}</span>
                </span>
                {c.status === 'disabled' ? null : connected ? (
                  <Button
                    variant="secondary"
                    disabled={disconnect.isPending}
                    data-connection={c.name}
                    data-action="disconnect"
                    onClick={() => {
                      setAsking(c.name);
                    }}
                  >
                    Disconnect <span className="visually-hidden">{c.name}</span>
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    disabled={connect.isPending}
                    data-connection={c.name}
                    data-action="connect"
                    onClick={() => {
                      setActed(true);
                      connect.mutate(c.name);
                    }}
                  >
                    Connect <span className="visually-hidden">{c.name}</span>
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ConfirmDialog
        copy={asking === null ? null : disconnectCopy(asking)}
        onCancel={() => {
          setAsking(null);
        }}
        onConfirm={() => {
          if (asking !== null) {
            const name = asking;
            setActed(true);
            disconnect.mutate(name, {
              onSuccess: () => {
                setFocusRow(name);
              },
            });
          }
          setAsking(null);
        }}
      />
    </section>
  );
}
