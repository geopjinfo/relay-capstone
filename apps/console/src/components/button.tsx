import type { ComponentProps, JSX } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'destructive' | 'success' | 'link';

const BASE =
  'inline-flex items-center justify-center gap-1.5 rounded-control py-1 font-medium ' +
  'transition-colors duration-(--dur-instant) ease-instrument motion-cut:transition-none cursor-pointer ' +
  'disabled:cursor-not-allowed disabled:border-border disabled:bg-subtle disabled:text-fg-subtle ' +
  // A busy or blocked control keeps focus with aria-disabled, so it gets the same look.
  'aria-disabled:cursor-not-allowed aria-disabled:border-border aria-disabled:bg-subtle aria-disabled:text-fg-subtle';

/**
 * The six button styles of brand direction C (REQ-240). Each one names its text and its
 * background token, and test/unit/styles.test.ts checks those pairs in both themes. A variant
 * with no `bg-` class sits on whatever is behind it: `bg`, `surface` or `subtle`.
 */
export const BUTTON_VARIANTS: Readonly<Record<ButtonVariant, string>> = {
  // Solid ink: the one main action on a screen.
  primary:
    'px-3 no-underline border border-primary bg-primary text-on-primary hover:bg-primary-hover',
  // Outline: an action beside the main one.
  secondary: 'px-3 no-underline border border-border-strong bg-surface text-fg hover:bg-hover',
  // No border until hovered: toolbar and row actions.
  ghost: 'px-3 no-underline border border-transparent bg-transparent text-fg hover:bg-hover',
  // Something that can't be undone, such as reject or revoke.
  destructive:
    'px-3 no-underline border border-danger-solid bg-danger-solid text-on-solid hover:bg-danger-text',
  // Approve, where a decision is the screen's whole point (D-2460).
  success:
    'px-3 no-underline border border-success-solid bg-success-solid text-on-solid hover:bg-success-text',
  // Reads as a link, for a secondary choice beside a form.
  link: 'border border-transparent bg-transparent px-0.5 text-link underline underline-offset-2',
};

/** The class list for a variant, so a link (`<a>`) can look like a button too. */
export function buttonClass(variant: ButtonVariant = 'primary', extra?: string): string {
  return [BASE, BUTTON_VARIANTS[variant], extra].filter(Boolean).join(' ');
}

export type ButtonProps = ComponentProps<'button'> & { variant?: ButtonVariant };

/** A real `<button>`, type "button" unless told otherwise, so it never submits a form by accident. */
export function Button({
  variant = 'primary',
  className,
  type = 'button',
  ...rest
}: ButtonProps): JSX.Element {
  return <button type={type} className={buttonClass(variant, className)} {...rest} />;
}
