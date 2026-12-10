import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@relay/contract/tenancy-rules';
import type { JSX } from 'react';

export interface Strength {
  /** 0 is too short to send; 1 to 4 fill that many segments. */
  level: 0 | 1 | 2 | 3 | 4;
  label: string;
  hint: string;
}

const LEVELS = [
  {
    level: 0,
    label: 'Too short',
    hint: `Use at least ${String(MIN_PASSWORD_LENGTH)} characters.`,
  },
  { level: 1, label: 'Weak', hint: 'Add a few more words.' },
  { level: 2, label: 'Fair', hint: 'Longer is stronger: add another word.' },
  { level: 3, label: 'Good', hint: 'A little longer makes it strong.' },
  { level: 4, label: 'Strong', hint: 'Good to go.' },
] as const satisfies readonly [Strength, Strength, Strength, Strength, Strength];

const TOO_LONG: Strength = {
  level: 0,
  label: 'Too long',
  hint: `Use at most ${String(MAX_PASSWORD_LENGTH)} characters.`,
};

/**
 * A rough guide, not a gate: length counts most, mixing letters, digits and symbols a little.
 * The api only enforces the length range, so nothing here can refuse a password.
 */
export function passwordStrength(password: string): Strength {
  if (password.length < MIN_PASSWORD_LENGTH) return LEVELS[0];
  if (password.length > MAX_PASSWORD_LENGTH) return TOO_LONG;
  // One character over and over is long but guessable.
  if (/^(.)\1*$/u.test(password)) return LEVELS[1];
  const classes = [/[a-z]/u, /[A-Z]/u, /[0-9]/u, /[^a-zA-Z0-9]/u].filter((r) =>
    r.test(password),
  ).length;
  const bonus =
    (password.length >= 16 ? 1 : 0) + (password.length >= 20 ? 1 : 0) + (classes >= 3 ? 1 : 0);
  return bonus === 0 ? LEVELS[1] : bonus === 1 ? LEVELS[2] : bonus === 2 ? LEVELS[3] : LEVELS[4];
}

const FILL: Record<Strength['level'], string> = {
  0: 'bg-danger-solid',
  1: 'bg-danger-solid',
  2: 'bg-warning-solid',
  3: 'bg-success-solid',
  4: 'bg-success-solid',
};

/**
 * Four segments and a word under the password field (REQ-720). The segments only change colour,
 * eased, and snap under Reduced motion (REQ-348); the word says the same thing for anyone who
 * can't see the colours.
 */
export function PasswordStrength(props: { password: string; id: string }): JSX.Element {
  const strength = props.password === '' ? null : passwordStrength(props.password);
  const filled = strength === null ? 0 : Math.max(strength.level, 1);
  // The live line stays mounted while empty, so its first words are announced too.
  return (
    <div className="grid gap-1">
      {strength !== null && (
        <div className="grid grid-cols-4 gap-1" aria-hidden="true" data-level={strength.level}>
          {[1, 2, 3, 4].map((segment) => (
            <span
              key={segment}
              className={`h-1 rounded-full transition-[background-color] duration-(--dur-fast) ease-instrument motion-cut:transition-none ${
                segment <= filled ? FILL[strength.level] : 'bg-subtle'
              }`}
            />
          ))}
        </div>
      )}
      <p id={props.id} className="m-0 text-sm text-fg-muted" aria-live="polite">
        {strength === null ? '' : `Strength: ${strength.label}. ${strength.hint}`}
      </p>
    </div>
  );
}
