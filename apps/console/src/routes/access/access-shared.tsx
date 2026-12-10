import type { EmailTokenError } from '@relay/contract';
import { MIN_PASSWORD_LENGTH } from '@relay/contract/tenancy-rules';
import { useEffect, useId, useRef, type JSX, type ReactNode, type Ref } from 'react';
import { ApiError } from '../../api/api-fetch.js';

/**
 * The signed-out pages share the sign-in page's narrow column and one heading. When a step
 * swaps the page (sent, confirmed, joined), focus moves to the new heading so a screen reader
 * reads where the user now is instead of staying on a button that is gone.
 */
export function AccessLayout(props: { title: string; children: ReactNode }): JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (shown.current !== null && shown.current !== props.title) heading.current?.focus();
    shown.current = props.title;
  }, [props.title]);
  return (
    <main className="mx-auto grid max-w-[28rem] gap-4 px-4 py-8">
      <h1 ref={heading} tabIndex={-1} className="outline-none">
        {props.title}
      </h1>
      {props.children}
    </main>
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

function resetStepLabel(step: number, currentStep: number, currentLabel: string): string {
  if (step === currentStep) return currentLabel;
  if (step === 1) return 'Email';
  if (step === 2) return 'Check your inbox';
  return 'New password';
}

export function StepStrip(props: { step: 1 | 2 | 3; of: 3; label: string }): JSX.Element {
  return (
    <ol aria-label="Reset progress" className="grid grid-cols-3 gap-1 p-0">
      {[1, 2, 3].map((step) => (
        <li
          key={step}
          aria-current={step === props.step ? 'step' : undefined}
          className={`block h-[3px] rounded-full ${
            step <= props.step ? 'bg-accent' : 'bg-border'
          }`}
        >
          <span className="sr-only">
            Step {step} of {props.of}: {resetStepLabel(step, props.step, props.label)}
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
