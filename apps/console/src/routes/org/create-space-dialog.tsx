import { localSlugProblem, slugify } from '@relay/contract/tenancy-rules';
import { useId, useState, type JSX } from 'react';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { FormDialog } from '../../components/form-dialog.js';
import { useSlugState, type SlugState } from '../../hooks/use-org-settings.js';
import { SETTINGS_INPUT, SETTINGS_LABEL } from '../settings-controls.js';

const SLUG_LINE: Record<SlugState, string> = {
  empty: 'Lower-case letters, digits and hyphens, 3 to 40 long.',
  checking: 'Checking...',
  available: 'Available.',
  taken: 'Already taken. Try another.',
  reserved: 'That word is reserved. Try another.',
  invalid: 'Use 3 to 40 lower-case letters, digits or single hyphens.',
};

/**
 * A next free-looking slug guess, or null when none fits the slug rules (D-2299). Only a trailing
 * `-<n>` without a leading zero counts as a number, so `acme-0` becomes `acme-0-2`. The number is
 * counted as a BigInt, so a long one never turns into `1e+30`. The live check still decides.
 */
export function nextSlug(slug: string): string | null {
  const numbered = /^(.*)-([1-9]\d*)$/u.exec(slug);
  const base = numbered?.[1] ?? slug;
  const number = numbered?.[2];
  const suffix = number === undefined ? '-2' : `-${(BigInt(number) + 1n).toString()}`;
  const room = Math.max(0, 40 - suffix.length);
  const trimmed = base.slice(0, room).replace(/-+$/u, '');
  if (trimmed === '') return null;
  const guess = `${trimmed}${suffix}`;
  return localSlugProblem(guess) === null ? guess : null;
}

/**
 * New organization or workspace (REQ-730): a name, and a slug suggested from it that the user
 * can change, checked as typed. Nothing is sent until Create is pressed.
 */
export function CreateSpaceDialog(props: {
  kind: 'org' | 'workspace';
  open: boolean;
  orgSlug: string | null;
  busy: boolean;
  /** Why the last create failed, shown inside the dialog where focus is. */
  error?: unknown;
  onCancel: () => void;
  onCreate: (body: { name: string; slug: string }) => void;
}): JSX.Element {
  const ids = { name: useId(), slug: useId(), line: useId() };
  const [name, setName] = useState('');
  // Null while the slug follows the name; set once the user edits it.
  const [typed, setTyped] = useState<string | null>(null);
  const slug = typed ?? slugify(name) ?? '';
  const state = useSlugState(props.kind, slug, props.orgSlug);
  const suggestion = state === 'taken' ? nextSlug(slug) : null;
  const noun = props.kind === 'org' ? 'organization' : 'workspace';
  const ready = name.trim() !== '' && state === 'available' && !props.busy;

  return (
    <FormDialog
      open={props.open}
      title={`New ${noun}`}
      description={
        props.kind === 'org'
          ? 'You become its owner. It starts with one workspace you can rename.'
          : 'Members of the organization get access only when you add them.'
      }
      submit={`Create ${noun}`}
      submitDisabled={!ready}
      submitHint={name.trim() === '' ? 'Enter a name.' : 'Pick an available address.'}
      returnFocus
      onCancel={() => {
        setName('');
        setTyped(null);
        props.onCancel();
      }}
      onSubmit={() => {
        if (ready) props.onCreate({ name: name.trim(), slug });
      }}
    >
      <div className="grid gap-1">
        <label htmlFor={ids.name} className={SETTINGS_LABEL}>
          Name
        </label>
        <input
          id={ids.name}
          className={SETTINGS_INPUT}
          maxLength={120}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
      </div>
      <div className="grid gap-1">
        <label htmlFor={ids.slug} className={SETTINGS_LABEL}>
          Address
        </label>
        <input
          id={ids.slug}
          className={`${SETTINGS_INPUT} font-mono`}
          maxLength={40}
          aria-describedby={ids.line}
          aria-invalid={state === 'taken' || state === 'reserved' || state === 'invalid'}
          value={slug}
          onChange={(event) => {
            setTyped(event.target.value.toLowerCase());
          }}
        />
        <p id={ids.line} className="m-0 text-sm text-fg-muted" aria-live="polite">
          {/* Shown, not announced: a pause in typing shouldn't say "Checking" each time. */}
          {state === 'checking' ? (
            <span aria-hidden="true">{SLUG_LINE.checking}</span>
          ) : (
            SLUG_LINE[state]
          )}
        </p>
        {suggestion !== null && (
          <Button
            variant="secondary"
            className="justify-self-start px-2 py-0.5 text-sm"
            onClick={() => {
              setTyped(suggestion);
            }}
          >
            Use {suggestion}
          </Button>
        )}
      </div>
      {props.error !== null && props.error !== undefined && <ErrorBanner error={props.error} />}
    </FormDialog>
  );
}
