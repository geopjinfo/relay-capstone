import type { Account } from '@relay/contract';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@relay/contract/tenancy-rules';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useState, type JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { FormDialog } from '../components/form-dialog.js';
import { useAccount, useAccountChange, useDeleteAccount } from '../hooks/use-account.js';
import { SignInCard, type LinkReturn } from './account-identities.js';
import { ExportCard } from './account-export.js';
import { TwoStepCard } from './account-two-step.js';
import {
  SETTINGS_CARD,
  SETTINGS_INPUT,
  SETTINGS_LABEL,
  SettingsReadState,
} from './settings-controls.js';

function ProfileCard({ account }: { account: Account }): JSX.Element {
  const id = useId();
  const change = useAccountChange();
  const [name, setName] = useState(account.display_name ?? '');
  const [saved, setSaved] = useState(false);
  const trimmed = name.trim();
  return (
    <section aria-labelledby={`${id}-h`} className={SETTINGS_CARD}>
      <h2 id={`${id}-h`} className="m-0 text-base">
        Profile
      </h2>
      <p className="m-0">
        {account.email}{' '}
        <span className="text-fg-muted">
          {account.email_verified ? '(verified)' : '(not verified yet)'}
        </span>
      </p>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setSaved(false);
          change.mutate(
            { kind: 'rename', displayName: trimmed },
            {
              onSuccess: () => {
                setSaved(true);
              },
            },
          );
        }}
      >
        <label className={SETTINGS_LABEL}>
          Display name
          <input
            className={SETTINGS_INPUT}
            maxLength={120}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setSaved(false);
            }}
          />
        </label>
        <Button
          type="submit"
          variant="secondary"
          disabled={change.isPending || trimmed === '' || trimmed === account.display_name}
        >
          Save name
        </Button>
      </form>
      {saved && (
        <p role="status" className="m-0">
          Name saved.
        </p>
      )}
      {change.error !== null && <ErrorBanner error={change.error} />}
    </section>
  );
}

function PasswordCard({ account }: { account: Account }): JSX.Element {
  const id = useId();
  const change = useAccountChange();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [done, setDone] = useState(false);
  const short = next.length > 0 && next.length < MIN_PASSWORD_LENGTH;
  const same = next !== '' && next === current;
  const ready =
    next.length >= MIN_PASSWORD_LENGTH && !same && (!account.has_password || current !== '');
  return (
    <section aria-labelledby={`${id}-h`} className={SETTINGS_CARD}>
      <h2 id={`${id}-h`} className="m-0 text-base">
        Password
      </h2>
      {!account.has_password && (
        <p className="m-0">
          This account signs in with a provider only. Set a password to sign in with email too.
        </p>
      )}
      <form
        aria-label={account.has_password ? 'Change password' : 'Set a password'}
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready) return;
          setDone(false);
          change.mutate(
            {
              kind: 'password',
              body: account.has_password
                ? { current_password: current, new_password: next }
                : { new_password: next },
            },
            {
              onSuccess: () => {
                setCurrent('');
                setNext('');
                setDone(true);
              },
            },
          );
        }}
      >
        {account.has_password && (
          <label className={SETTINGS_LABEL}>
            Current password
            <input
              type="password"
              autoComplete="current-password"
              className={SETTINGS_INPUT}
              maxLength={MAX_PASSWORD_LENGTH}
              value={current}
              onChange={(event) => {
                setCurrent(event.target.value);
              }}
            />
          </label>
        )}
        <label className={SETTINGS_LABEL}>
          New password
          <input
            type="password"
            autoComplete="new-password"
            className={SETTINGS_INPUT}
            maxLength={MAX_PASSWORD_LENGTH}
            aria-describedby={`${id}-hint`}
            aria-invalid={short || same}
            value={next}
            onChange={(event) => {
              setNext(event.target.value);
            }}
          />
        </label>
        <p id={`${id}-hint`} className="m-0 text-sm text-fg-muted">
          {same
            ? 'The new password must differ from the current one.'
            : `At least ${String(MIN_PASSWORD_LENGTH)} characters.`}
        </p>
        <div>
          <Button type="submit" variant="secondary" disabled={!ready || change.isPending}>
            {account.has_password ? 'Change password' : 'Set password'}
          </Button>
        </div>
      </form>
      {done && (
        <p role="status" className="m-0">
          Password saved.
        </p>
      )}
      {change.error !== null && <ErrorBanner error={change.error} />}
    </section>
  );
}

function DeleteCard({ account }: { account: Account }): JSX.Element {
  const id = useId();
  const remove = useDeleteAccount();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const blocked = account.sole_owner_of.length > 0;
  // Ownership can change after the page loaded; the api's 409 says so (REQ-726).
  const soleOwner = remove.error instanceof ApiError && remove.error.code === 'sole_org_owner';
  const ready =
    email.trim().toLowerCase() === account.email.toLowerCase() &&
    (!account.totp_enabled || /^[0-9]{6}$/.test(code)) &&
    !remove.isPending;
  const close = (): void => {
    setOpen(false);
    setEmail('');
    setCode('');
  };
  return (
    <section aria-labelledby={`${id}-h`} className={SETTINGS_CARD}>
      <h2 id={`${id}-h`} className="m-0 text-base">
        Delete account
      </h2>
      {blocked ? (
        <>
          <p className="m-0">
            You are the only owner of these organizations. Make someone else owner in{' '}
            <Link to="/settings/admin/$page" params={{ page: 'org-members' }}>
              Organization members
            </Link>{' '}
            first:
          </p>
          <ul className="m-0 pl-4">
            {account.sole_owner_of.map((org) => (
              <li key={org.org_id}>{org.name}</li>
            ))}
          </ul>
        </>
      ) : (
        <p className="m-0">
          Removes your sign-in, sessions and API keys and takes you out of every organization. Runs
          and audit entries you made stay, under your email.
        </p>
      )}
      <div>
        <Button
          variant="secondary"
          disabled={blocked}
          onClick={() => {
            setOpen(true);
          }}
        >
          Delete account
        </Button>
      </div>
      <FormDialog
        open={open}
        title="Delete your account?"
        description="This can't be undone. Type your email to confirm."
        submit="Delete account"
        submitDisabled={!ready}
        submitHint={
          account.totp_enabled ? 'Type your email and a current code.' : 'Type your email.'
        }
        returnFocus
        onCancel={close}
        onSubmit={() => {
          if (!ready) return;
          remove.mutate(
            account.totp_enabled
              ? { confirm_email: email.trim(), code }
              : { confirm_email: email.trim() },
          );
        }}
      >
        <label className={SETTINGS_LABEL}>
          Email
          <input
            type="email"
            autoComplete="off"
            className={SETTINGS_INPUT}
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
        </label>
        {account.totp_enabled && (
          <label className={SETTINGS_LABEL}>
            Authenticator code
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              className={SETTINGS_INPUT}
              maxLength={6}
              value={code}
              onChange={(event) => {
                setCode(event.target.value.replace(/\D/g, ''));
              }}
            />
          </label>
        )}
        {soleOwner ? (
          <p role="alert" className="m-0">
            You&apos;re still the only owner of an organization or workspace. Make someone else an
            owner in{' '}
            <Link to="/settings/admin/$page" params={{ page: 'org-members' }} onClick={close}>
              Organization members
            </Link>
            , then delete the account.
          </p>
        ) : (
          remove.error !== null && <ErrorBanner error={remove.error} />
        )}
      </FormDialog>
    </section>
  );
}

/**
 * `#/settings/account` (REQ-726): your profile, password, sign-in methods and deletion. A
 * provider link comes back here with `?linked=` or `?error=`, said once and then dropped from
 * the address so a reload doesn't repeat it (REQ-722). The export email lands with `?export=`.
 */
export function AccountPage(props: {
  returned?: LinkReturn;
  exportId?: string | undefined;
}): JSX.Element {
  const account = useAccount();
  const navigate = useNavigate();
  const [returned] = useState<LinkReturn>(() => props.returned ?? {});
  // The export email's `?export=` is held like a link return, then dropped from the address.
  const [askedExport] = useState(() => props.exportId ?? null);
  const came =
    props.returned?.linked !== undefined ||
    props.returned?.error !== undefined ||
    props.exportId !== undefined;
  useEffect(() => {
    if (came) void navigate({ to: '/settings/$page', params: { page: 'account' }, replace: true });
  }, [came, navigate]);
  return (
    <section aria-labelledby="settings-title" className="grid min-w-0 max-w-3xl gap-3">
      <h1 id="settings-title" className="m-0">
        Account
      </h1>
      {account.data ? (
        <>
          <ProfileCard account={account.data} />
          <PasswordCard account={account.data} />
          <SignInCard account={account.data} returned={returned} />
          <TwoStepCard account={account.data} />
          <ExportCard asked={askedExport} />
          <DeleteCard account={account.data} />
        </>
      ) : account.data === null ? (
        <p>Account settings need a Relay version with accounts. Appearance is in its own page.</p>
      ) : (
        <SettingsReadState query={account} />
      )}
    </section>
  );
}
