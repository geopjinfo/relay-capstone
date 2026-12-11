import type { Account, SignInProvider } from '@relay/contract';
import { useId, useState, type JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { Panel, PANEL_LIST, PANEL_ROW } from '../components/panel.js';
import { ProviderLink } from '../components/provider-link.js';
import { useSignInExtras } from '../hooks/use-access.js';
import { useUnlinkIdentity } from '../hooks/use-account.js';

const PROVIDERS: Record<SignInProvider, string> = { google: 'Google', github: 'GitHub' };

/** Where a link from this page came back: `?linked=google` or `?error=…` (REQ-722). */
export interface LinkReturn {
  linked?: string | undefined;
  error?: string | undefined;
}

function isProvider(value: string | undefined): value is SignInProvider {
  return value === 'google' || value === 'github';
}

/** The one line for how a link came back, or null when the page wasn't opened by one. */
export function linkReturnText(returned: LinkReturn): { text: string; failed: boolean } | null {
  if (isProvider(returned.linked)) {
    return {
      text: `${PROVIDERS[returned.linked]} is linked. You can sign in with it from now on.`,
      failed: false,
    };
  }
  if (returned.error === undefined) return null;
  const text: Record<string, string> = {
    reauth_required:
      'Linking needs a sign-in from the last 10 minutes. Sign out, sign in again, then link it.',
    identity_taken:
      'That provider account is already linked to a different Relay account, or this account already has one there.',
    sso_unavailable: "The provider didn't answer. Try again in a minute.",
    sso_failed: "Linking didn't finish. Start again.",
  };
  return { text: text[returned.error] ?? "Linking didn't finish. Start again.", failed: true };
}

function unlinkFailure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'last_sign_in_method') {
      return 'This is the only way left to sign in. Set a password or link another provider first.';
    }
    // Only the stale-session refusal is `forbidden`; other 403s carry their own reason.
    if (error.code === 'forbidden') {
      return 'Unlinking needs a sign-in from the last 10 minutes. Sign out, sign in again, then unlink.';
    }
    if (error.code !== null) return error.message;
  }
  return "Couldn't unlink. Check your connection and try again.";
}

function linkedChip(linked: boolean): JSX.Element {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-control border border-border bg-subtle px-1.5 text-xs">
      <span
        aria-hidden="true"
        className={`size-1.5 rounded-full ${linked ? 'bg-success-solid' : 'bg-fg-subtle'}`}
      />
      {linked ? 'On' : 'Off'}
    </span>
  );
}

/**
 * Sign-in methods on the Account page (REQ-722, REQ-726): password and two-step state, each
 * provider the install offers, linked with its email and Unlink, or a Link button that starts
 * the provider's flow. Unlinking ends every other session, so it asks first, and the last way to
 * sign in can't be unlinked.
 */
export function SignInCard(props: { account: Account; returned: LinkReturn }): JSX.Element {
  const { account } = props;
  const id = useId();
  const extra = useSignInExtras();
  const unlink = useUnlinkIdentity();
  const [asking, setAsking] = useState<SignInProvider | null>(null);
  const [returned] = useState(() => linkReturnText(props.returned));
  const offered = new Set<SignInProvider>([
    ...(extra?.providers ?? []),
    ...account.identities.map((i) => i.provider),
  ]);
  const methods = (account.has_password ? 1 : 0) + account.identities.length;
  const failure = unlink.isError ? unlinkFailure(unlink.error) : null;

  return (
    <Panel titleId={`${id}-h`} title="Linked accounts" flush>
      <section aria-label="Sign-in methods" className="contents">
        {returned !== null && (
          <p role={returned.failed ? 'alert' : 'status'} className="m-0 px-4 py-3">
            {returned.text}
          </p>
        )}
        <ul className={PANEL_LIST}>
          <li className={`${PANEL_ROW} flex flex-wrap items-center justify-between gap-3`}>
            <span className="min-w-0">
              <span className="block font-medium">Email and password</span>
              <span className="block text-sm text-fg-muted">
                {account.has_password ? 'Available for sign-in' : 'Not set'}
              </span>
            </span>
            {linkedChip(account.has_password)}
          </li>
          {[...offered].map((provider) => {
            const identity = account.identities.find((i) => i.provider === provider);
            const name = PROVIDERS[provider];
            if (identity === undefined) {
              return (
                <li
                  key={provider}
                  className={`${PANEL_ROW} flex flex-wrap items-center justify-between gap-3`}
                >
                  <span className="min-w-0">
                    <span className="block font-medium">{name}</span>
                    <span className="block text-sm text-fg-muted">Not linked</span>
                    <span className="sr-only">{name}: not linked</span>
                  </span>
                  <span className="w-44">
                    <ProviderLink
                      provider={name}
                      href={`/auth/${provider}/start?intent=link`}
                      label={`Link ${name}`}
                      signsIn={false}
                    />
                  </span>
                </li>
              );
            }
            const last = methods <= 1;
            return (
              <li
                key={provider}
                className={`${PANEL_ROW} flex flex-wrap items-center justify-between gap-3`}
              >
                <span className="min-w-0">
                  <span className="block font-medium">{name}</span>
                  <span className="block text-sm text-fg-muted">{identity.email}</span>
                  <span className="sr-only">
                    {name}: {identity.email}
                  </span>
                  {last && (
                    <span id={`${id}-last`} className="block text-sm text-fg-muted">
                      The only way to sign in. Set a password first.
                    </span>
                  )}
                </span>
                <Button
                  variant="ghost"
                  aria-disabled={last || unlink.isPending}
                  aria-describedby={last ? `${id}-last` : undefined}
                  onClick={() => {
                    if (last || unlink.isPending) return;
                    unlink.reset();
                    setAsking(provider);
                  }}
                >
                  Unlink {name}
                </Button>
              </li>
            );
          })}
          <li className={`${PANEL_ROW} flex flex-wrap items-center justify-between gap-3`}>
            <span className="min-w-0">
              <span className="block font-medium">Authenticator (two-step)</span>
              <span className="block text-sm text-fg-muted">
                {account.totp_enabled ? 'Asked for password sign-in' : 'Not set up'}
              </span>
            </span>
            {linkedChip(account.totp_enabled)}
          </li>
        </ul>
        {offered.size > account.identities.length && (
          <p className="m-0 px-4 py-3 text-sm text-fg-muted">
            Linking needs a sign-in from the last 10 minutes.
          </p>
        )}
        {unlink.isSuccess && isProvider(unlink.variables) && (
          <p role="status" className="m-0 px-4 py-3">
            {PROVIDERS[unlink.variables]} is unlinked. Other sessions of this account were signed
            out.
          </p>
        )}
        {failure !== null && (
          <p role="alert" className="m-0 px-4 py-3">
            {failure}
          </p>
        )}
      </section>
      <ConfirmDialog
        copy={
          asking === null
            ? null
            : {
                title: `Unlink ${PROVIDERS[asking]}?`,
                description: `You won't be able to sign in with ${PROVIDERS[asking]} until you link it again. Every other session of this account is signed out.`,
                confirm: `Unlink ${PROVIDERS[asking]}`,
                destructive: true,
              }
        }
        onCancel={() => {
          setAsking(null);
        }}
        onConfirm={() => {
          if (asking !== null) unlink.mutate(asking);
          setAsking(null);
        }}
      />
    </Panel>
  );
}
