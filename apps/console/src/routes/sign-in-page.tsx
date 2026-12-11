import type { AuthMethods, LoginRequest, SessionView, SignInError } from '@relay/contract';
import { useEffect, useId, useState, type JSX, type SyntheticEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { markFreshSignIn } from '../app/fresh-sign-in.js';
import { pendingInvite, rememberInvite } from '../app/pending-invite.js';
import { Button, buttonClass } from '../components/button.js';
import { ProviderLink } from '../components/provider-link.js';
import { AuthArt } from './access/auth-art.js';
import { AuthBrand } from './access/access-shared.js';
import { useSignInExtras } from '../hooks/use-access.js';
import { useSignIn } from '../hooks/use-sign-in.js';

/** The OIDC start route; a full navigation, since the provider's page is not ours. */
export const OIDC_START_PATH = '/auth/oidc/start';
export const SAML_START_PATH = '/auth/saml/start';

const PROVIDER_ERRORS: Record<SignInError, string> = {
  sso_unavailable: "The sign-in provider didn't answer. Try again in a minute.",
  sso_failed: "Signing in through your provider didn't finish. Start again.",
  no_account: 'That account has no access to Relay. Ask an administrator to add you.',
  mfa_required:
    'Your provider signed you in with one factor. Turn on two-step sign-in there, then start again.',
  totp_enrolment_required:
    'Admins and owners must enrol a Relay authenticator. Contact your operator to set up TOTP, then sign in again.',
  link_required:
    'An account with this email already exists, and it can’t be linked on its own. Sign in with your password, then link the provider under Account.',
  identity_taken:
    'That provider account belongs to a different Relay account. Sign in with that account, or with your email and password.',
  reauth_required:
    'Linking a provider needs a recent sign-in. Sign in again, then link it under Account within 10 minutes.',
  sso_not_configured: 'No organization has single sign-on for that email domain.',
  sso_required: 'Your organization signs you in through its own provider. Use Sign in with SSO.',
  terms_outdated: 'The terms changed while you were signing up. Read them again, then continue.',
  signup_refused:
    "We couldn't create an account that way. Try again later, or sign up with your email.",
};

function inviteInHash(): string | null {
  const at = window.location.hash.indexOf('?');
  return at === -1 ? null : new URLSearchParams(window.location.hash.slice(at + 1)).get('invite');
}

function dropInviteFromHash(): void {
  const at = window.location.hash.indexOf('?');
  if (at === -1) return;
  const query = new URLSearchParams(window.location.hash.slice(at + 1));
  if (!query.has('invite')) return;
  query.delete('invite');
  const rest = query.toString();
  const hash = `${window.location.hash.slice(0, at)}${rest === '' ? '' : `?${rest}`}`;
  window.history.replaceState(window.history.state, '', hash);
}

/** The line for a provider sign-in that sent the browser back with `?error=` (REQ-211, REQ-722). */
export function providerError(code: string | null): string | null {
  if (code === null) return null;
  for (const [known, message] of Object.entries(PROVIDER_ERRORS)) {
    if (known === code) return message;
  }
  return "Signing in didn't finish. Start again.";
}

/**
 * Console sign-in (REQ-211): email, password and the authenticator code when local login is on,
 * a provider button when OIDC is. Plain labelled fields, so paste and password managers work
 * (WCAG 3.3.8, REQ-084); the code field asks for the one-time code autofill.
 */
export function SignInPage(props: {
  methods: AuthMethods;
  ended: boolean;
  error: string | null;
  onSignedIn: (session: SessionView, runEventSession: string | undefined) => void;
  onUseToken: () => void;
}): JSX.Element {
  const signIn = useSignIn();
  // v3 sign-up, providers and reset; null (and nothing extra shown) on an api without them.
  const extra = useSignInExtras();
  const ids = { email: useId(), password: useId(), code: useId() };
  const [form, setForm] = useState({ email: '', password: '', code: '' });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // A provider sign-in refused on the way to an invite comes back with `&invite=` (REQ-722):
  // kept in memory for after sign-in and taken out of the address bar.
  const [invite] = useState(() => {
    rememberInvite(inviteInHash());
    return pendingInvite();
  });
  useEffect(() => {
    dropInviteFromHash();
  }, []);
  const notice = props.ended ? 'Your session ended. Sign in again.' : providerError(props.error);
  // The hosted trial's shared account signs in without a code (REQ-652).
  const demoEmail = props.methods.demo_account?.email;
  const demo = demoEmail !== undefined && form.email.trim().toLowerCase() === demoEmail;

  const submit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const body: LoginRequest = {
      email: form.email.trim(),
      password: form.password,
      ...(demo ? {} : { code: form.code.trim() }),
    };
    signIn(body)
      .then(({ session, runEventSession }) => {
        markFreshSignIn();
        props.onSignedIn(session, runEventSession);
      })
      .catch((err: unknown) => {
        setFailure(err instanceof ApiError ? err.message : "Couldn't sign in. Try again.");
        // A code is good once; the next attempt needs the next one.
        setForm((f) => ({ ...f, code: '' }));
        setBusy(false);
      });
  };

  const field = (name: keyof typeof form) => ({
    value: form[name],
    onChange: (e: { target: { value: string } }) => {
      setForm((f) => ({ ...f, [name]: e.target.value }));
    },
  });

  return (
    <main
      data-auth-shell="sign-in"
      className="grid min-h-dvh bg-bg text-fg lg:grid-cols-[minmax(360px,1fr)_minmax(0,1.25fr)]"
    >
      <section className="flex min-h-dvh flex-col bg-surface px-8 py-8 sm:px-[clamp(1.5rem,5vw,4.5rem)]">
        <AuthBrand />
        <div data-auth-content className="my-auto grid w-full max-w-[23.75rem] gap-[18px] py-8">
          <div className="grid gap-1.5">
            <h1 className="m-0 text-[28px] leading-[34px] font-semibold tracking-tight">
              Sign in to Relay
            </h1>
            <p className="m-0 text-fg-muted">
              Runs that finish once, with a person in the loop where it matters.
            </p>
          </div>
          {notice !== null && <p role="alert">{notice}</p>}
          {invite !== null && <p>Your invite opens once you&apos;re signed in.</p>}
          {extra !== null && extra.providers.length > 0 && (
            <ul
              className="m-0 grid list-none grid-cols-2 gap-2 p-0"
              aria-label="Sign in with a provider"
            >
              {extra.providers.map((provider) => (
                <li key={provider}>
                  <ProviderLink
                    provider={provider === 'google' ? 'Google' : 'GitHub'}
                    href={
                      invite === null
                        ? `/auth/${provider}/start`
                        : `/auth/${provider}/start?invite=${encodeURIComponent(invite)}`
                    }
                    label={`Continue with ${provider === 'google' ? 'Google' : 'GitHub'}`}
                  />
                </li>
              ))}
            </ul>
          )}
          {(props.methods.oidc || props.methods.saml === true) && (
            <div className="grid gap-2">
              {props.methods.oidc && (
                <a
                  className={buttonClass('secondary', 'w-full')}
                  href={OIDC_START_PATH}
                  onClick={() => {
                    markFreshSignIn(true);
                  }}
                >
                  Sign in with SSO
                </a>
              )}
              {props.methods.saml === true && (
                <a className={buttonClass('secondary', 'w-full')} href={SAML_START_PATH}>
                  Sign in with SAML
                </a>
              )}
            </div>
          )}
          {props.methods.local && (
            <>
              {(props.methods.oidc ||
                props.methods.saml === true ||
                (extra !== null && extra.providers.length > 0)) && (
                <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 text-sm text-fg-muted">
                  <span className="border-t border-border" aria-hidden="true" />
                  <span>or with email</span>
                  <span className="border-t border-border" aria-hidden="true" />
                </div>
              )}
              <form className="grid gap-3" onSubmit={submit} aria-label="Sign in with email">
                {failure !== null && <p role="alert">{failure}</p>}
                {demoEmail !== undefined && (
                  <p>
                    Demo account: <strong>{demoEmail}</strong>. It signs in with its password alone,
                    and its workflows and runs are reset every night.
                  </p>
                )}
                <label htmlFor={ids.email}>Email</label>
                <input
                  id={ids.email}
                  className="w-full"
                  name="email"
                  type="email"
                  autoComplete="username"
                  required
                  {...field('email')}
                />
                <div className="flex items-baseline justify-between gap-3">
                  <label htmlFor={ids.password}>Password</label>
                  {extra?.password_reset === true && (
                    <a className="text-sm" href="#/reset">
                      Forgot your password?
                    </a>
                  )}
                </div>
                <input
                  id={ids.password}
                  className="w-full"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  {...field('password')}
                />
                {!demo && (
                  <>
                    <label htmlFor={ids.code}>Authenticator code</label>
                    <input
                      id={ids.code}
                      className="w-full"
                      name="code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      required
                      {...field('code')}
                    />
                  </>
                )}
                <Button variant="primary" type="submit" disabled={busy}>
                  {busy ? 'Signing in...' : 'Sign in'}
                </Button>
              </form>
            </>
          )}
          {extra?.signup === true && (
            <p>
              New to Relay? <a href="#/signup">Create an account</a>
            </p>
          )}
          <p>
            <Button variant="link" onClick={props.onUseToken}>
              Use an API token instead
            </Button>
          </p>
        </div>
      </section>
      <AuthArt />
    </main>
  );
}
