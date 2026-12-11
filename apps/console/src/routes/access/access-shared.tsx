import type { EmailTokenError } from '@relay/contract';
import { MIN_PASSWORD_LENGTH } from '@relay/contract/tenancy-rules';
import { useEffect, useId, useRef, type JSX, type ReactNode, type Ref } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { TraceMark } from '../../components/trace-mark.js';
import { AuthArt } from './auth-art.js';

function AuthBrand(): JSX.Element {
  return (
    <a href="#/sign-in" className="inline-flex items-center gap-2.5 text-fg no-underline">
      <TraceMark size={28} />
      <span className="text-lg font-semibold tracking-tight">relay</span>
      <span aria-hidden="true" className="inline-block h-3.5 w-[7px] bg-accent" />
    </a>
  );
}

/**
 * The app preview's signed-out frame (D-2484): the brand and a narrow form column on the left,
 * and a decorative trace on a dot grid on the right from `lg` up. Sign-in and the access pages
 * both draw it, so the two never drift.
 */
export function AuthFrame(props: {
  shell: string;
  signupArt?: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <main
      data-auth-shell={props.shell}
      className="grid min-h-dvh bg-bg text-fg lg:grid-cols-[minmax(360px,1fr)_minmax(0,1.25fr)]"
    >
      <section className="flex min-h-dvh flex-col bg-surface px-8 py-8 sm:px-[clamp(1.5rem,5vw,4.5rem)]">
        <AuthBrand />
        <div data-auth-content className="my-auto grid w-full max-w-[23.75rem] gap-[18px] py-8">
          {props.children}
        </div>
      </section>
      <AuthArt signup={props.signupArt === true} />
    </main>
  );
}

/** The large heading of a signed-out page; focusable, so a step swap can move focus to it. */
export function AuthTitle({
  children,
  headingRef,
}: {
  children: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
}): JSX.Element {
  return (
    <h1
      ref={headingRef}
      tabIndex={-1}
      className="m-0 text-[28px] leading-[34px] font-semibold tracking-tight outline-none"
    >
      {children}
    </h1>
  );
}

/**
 * The signed-out pages share one frame and one heading. When a step swaps the page (sent,
 * confirmed, joined), focus moves to the new heading so a screen reader reads where the user
 * now is instead of staying on a button that is gone.
 */
export function AccessLayout(props: {
  title: string;
  children: ReactNode;
  signupArt?: boolean;
}): JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (shown.current !== null && shown.current !== props.title) heading.current?.focus();
    shown.current = props.title;
  }, [props.title]);
  return (
    <AuthFrame shell="access" signupArt={props.signupArt === true}>
      <AuthTitle headingRef={heading}>{props.title}</AuthTitle>
      {props.children}
    </AuthFrame>
  );
}

/** Why a submit failed, taking focus so it is heard and the user starts from it. */
export function FailureLine(props: { text: string | null }): JSX.Element | null {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (props.text !== null) line.current?.focus();
  }, [props.text]);
  if (props.text === null) return null;
  return (
    <p ref={line} role="alert" tabIndex={-1}>
      {props.text}
    </p>
  );
}

const RESET_STEPS = ['Email', 'Check your inbox', 'New password'] as const;

/** The reset flow's three steps as bars; an ordered list, since the steps are discrete. */
export function StepStrip(props: { step: 1 | 2 | 3 }): JSX.Element {
  return (
    <ol aria-label="Reset progress" className="m-0 grid list-none grid-cols-3 gap-1 p-0">
      {RESET_STEPS.map((name, index) => (
        <li
          key={name}
          aria-current={index + 1 === props.step ? 'step' : undefined}
          className={`block h-[3px] rounded-control ${index < props.step ? 'bg-accent' : 'bg-border'}`}
        >
          <span className="sr-only">
            Step {index + 1} of 3: {name}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function Field({
  ref,
  ...props
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  type?: 'email' | 'password' | 'text';
  autoComplete: string;
  minLength?: number;
  /** Why this field would be refused, shown under it once a submit was tried (REQ-720). */
  error?: string | null;
  ref?: Ref<HTMLInputElement>;
  /** Another line read with the field, such as the password strength. */
  describedBy?: string | undefined;
  children?: ReactNode;
}): JSX.Element {
  const id = useId();
  const hintId = useId();
  const errorId = useId();
  const error = props.error ?? null;
  const describedBy = [
    error === null ? null : errorId,
    props.hint === undefined ? null : hintId,
    props.describedBy ?? null,
  ]
    .filter((part) => part !== null)
    .join(' ');
  return (
    <div className="grid gap-1">
      <label htmlFor={id}>{props.label}</label>
      <input
        ref={ref}
        id={id}
        className="w-full"
        type={props.type ?? 'text'}
        autoComplete={props.autoComplete}
        required
        minLength={props.minLength}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={describedBy === '' ? undefined : describedBy}
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
        }}
      />
      {error !== null && (
        <p id={errorId} className="m-0 text-sm text-danger-text">
          {error}
        </p>
      )}
      {props.hint !== undefined && (
        <p id={hintId} className="text-sm text-fg-muted">
          {props.hint}
        </p>
      )}
      {props.children}
    </div>
  );
}

export const PASSWORD_HINT = `At least ${String(MIN_PASSWORD_LENGTH)} characters. A long phrase is easiest to remember.`;

const TOKEN_ERRORS: Record<EmailTokenError, string> = {
  token_invalid: "That link isn't valid. Copy the whole link from the email, or ask for a new one.",
  token_expired: 'That link has expired. Ask for a new one below.',
  token_used: 'That link was already used. Sign in, or ask for a new one below.',
};

/** One line for a refused emailed link, the api's own words for anything else. */
export function failureText(error: unknown): string {
  if (error instanceof ApiError) {
    for (const [code, text] of Object.entries(TOKEN_ERRORS)) if (code === error.code) return text;
    if (error.status === 429) return 'Too many tries. Wait a minute and try again.';
    if (error.code !== null) return error.message;
    // An answer without Relay's error body came from a proxy or a restart, not the network.
    if (error.status !== null)
      return `Relay couldn't answer just now (HTTP ${String(error.status)}). Try again in a moment.`;
  }
  return "Couldn't reach Relay. Check your connection and try again.";
}

/** The query after `?` in the hash, so emailed links can carry their token in the fragment. */
export function hashParams(hash: string): URLSearchParams {
  const at = hash.indexOf('?');
  return new URLSearchParams(at === -1 ? '' : hash.slice(at + 1));
}

/**
 * Drops a token from the address bar once read, so it isn't left in history or a screenshot.
 * The fragment never reaches a server or a Referer, which is why the links put it there.
 */
export function forgetToken(path: string): void {
  window.history.replaceState(window.history.state, '', `#${path}`);
}

// An invite token handed from the invite page to sign-up in memory, never through the URL.
let heldInvite: string | null = null;

export function holdInvite(token: string): void {
  heldInvite = token;
}

/** The invite handed over by `holdInvite`, once. */
export function takeInvite(): string | null {
  const token = heldInvite;
  heldInvite = null;
  return token;
}
