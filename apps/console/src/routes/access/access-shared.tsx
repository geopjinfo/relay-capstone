import type { EmailTokenError } from '@relay/contract';
import { useId, type JSX, type ReactNode } from 'react';
import { ApiError } from '../../api/api-fetch.js';

/** The signed-out pages share the sign-in page's narrow column and one heading. */
export function AccessLayout(props: { title: string; children: ReactNode }): JSX.Element {
  return (
    <main className="mx-auto grid max-w-[28rem] gap-4 px-4 py-8">
      <h1>{props.title}</h1>
      {props.children}
    </main>
  );
}

export function Field(props: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  type?: 'email' | 'password' | 'text';
  autoComplete: string;
  minLength?: number;
}): JSX.Element {
  const id = useId();
  const hintId = useId();
  return (
    <div className="grid gap-1">
      <label htmlFor={id}>{props.label}</label>
      <input
        id={id}
        type={props.type ?? 'text'}
        autoComplete={props.autoComplete}
        required
        minLength={props.minLength}
        aria-describedby={props.hint === undefined ? undefined : hintId}
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
        }}
      />
      {props.hint !== undefined && (
        <p id={hintId} className="text-sm text-fg-muted">
          {props.hint}
        </p>
      )}
    </div>
  );
}

export const PASSWORD_HINT = 'At least 12 characters. A long phrase is easiest to remember.';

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
