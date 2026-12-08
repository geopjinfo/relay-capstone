import { useRouter } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { hrefFor } from '../app/router.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { nlCompilerEnabled, templatesEnabled, useBootFlagsQuery } from '../hooks/use-profile.js';
import { useTemplates } from '../hooks/use-templates.js';
import { nearbyTemplates } from './nearby-templates.js';
import { useStartFromDescription, type StartOutcome } from './use-describe-start.js';

// The contract's COMPILE_DESCRIPTION_MAX; the console imports contract types only.
const DESCRIPTION_MAX = 4_000;

/** `#/describe`: a description becomes a new draft workflow, opened in the builder (REQ-328). */
export function DescribeStartPage(): JSX.Element {
  const flags = useBootFlagsQuery();
  return (
    <section aria-labelledby="describe-start-title" className="grid content-start gap-3">
      <p className="m-0 text-sm">
        <a href={hrefFor({ name: 'workflows' })}>Workflows</a>
      </p>
      <h1 id="describe-start-title">Start from plain English</h1>
      {flags.isPending ? (
        <Loading />
      ) : flags.isError ? (
        <ErrorBanner error={flags.error} onRetry={() => void flags.refetch()} />
      ) : nlCompilerEnabled(flags.data) ? (
        <DescribeForm templates={templatesEnabled(flags.data)} />
      ) : (
        <p className="m-0">
          Drafting from a description is off. It needs the production profile with
          NL_COMPILER_ENABLED on.
        </p>
      )}
    </section>
  );
}

type Outcome =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'empty' }
  | (Extract<StartOutcome, { kind: 'refused' }> & { readonly description: string })
  | Extract<StartOutcome, { kind: 'failed' }>;

function DescribeForm(props: { templates: boolean }): JSX.Element {
  const fieldId = useId();
  const router = useRouter();
  const start = useStartFromDescription();
  const [text, setText] = useState('');
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });
  const busy = outcome.kind === 'busy';
  // A compile can take a minute; if the person has gone elsewhere by then, it doesn't pull them back.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const draft = async () => {
    if (busy) return;
    const description = text.trim();
    if (description === '') {
      setOutcome({ kind: 'empty' });
      return;
    }
    setOutcome({ kind: 'busy' });
    const res = await start(description);
    if (!mounted.current) return;
    if (res.kind === 'drafted') {
      void router.navigate({
        to: '/workflows/$workflowId/builder',
        params: { workflowId: res.workflowId },
      });
      return;
    }
    setOutcome(res.kind === 'refused' ? { ...res, description } : res);
  };

  return (
    <div className="grid max-w-prose gap-2">
      <label htmlFor={fieldId} className="grid gap-1 text-sm font-medium">
        What should the workflow do?
        <textarea
          id={fieldId}
          rows={5}
          maxLength={DESCRIPTION_MAX}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
          className="rounded-control border px-2 py-1 font-sans text-sm font-normal"
        />
      </label>
      <p className="m-0 text-sm text-fg-muted">
        Relay drafts the workflow and opens it in the builder. It isn&apos;t published: nothing runs
        until you publish it.
      </p>
      {/* Never disabled: a button disabled under focus drops focus to the page. */}
      <Button
        className="justify-self-start"
        aria-disabled={busy}
        onClick={() => {
          void draft();
        }}
      >
        {busy ? 'Drafting…' : 'Draft it'}
      </Button>
      <p role="status" className="m-0 text-sm">
        {busy && 'Drafting from your description. This can take a minute.'}
        {outcome.kind === 'empty' && 'Write what the workflow should do first.'}
        {outcome.kind === 'refused' && 'Not drafted. The reason is below.'}
      </p>
      {outcome.kind === 'refused' && (
        <RefusalCard key={outcome.description} outcome={outcome} templates={props.templates} />
      )}
      {outcome.kind === 'failed' && (
        <>
          <ErrorBanner error={outcome.error} />
          <p className="m-0 text-sm">
            If the request timed out, the draft may still have been made: check{' '}
            <a href={hrefFor({ name: 'workflows' })}>Workflows</a> before trying again.
          </p>
        </>
      )}
    </div>
  );
}

function RefusalCard(props: {
  outcome: Extract<Outcome, { kind: 'refused' }>;
  templates: boolean;
}): JSX.Element {
  const { outcome } = props;
  const headingId = useId();
  // The answer arrives after a wait; focus goes to it, as a keyboard user is left on the button.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section aria-labelledby={headingId} className="grid gap-2 rounded-control border p-3">
      <h2 id={headingId} ref={heading} tabIndex={-1} className="m-0 text-base">
        Relay can&apos;t build this one
      </h2>
      <p className="m-0 text-sm">{outcome.reason}</p>
      {outcome.missing.length > 0 && (
        <p className="m-0 text-sm text-fg-muted">{`Missing: ${outcome.missing.join(', ')}.`}</p>
      )}
      {outcome.recorded !== null && <p className="m-0 text-xs text-fg-muted">{outcome.recorded}</p>}
      {props.templates ? (
        <NearbyTemplates description={outcome.description} missing={outcome.missing} />
      ) : (
        <p className="m-0 text-sm">Change the description and try again.</p>
      )}
    </section>
  );
}

function NearbyTemplates(props: { description: string; missing: readonly string[] }): JSX.Element {
  const list = useTemplates();
  if (list.isPending) return <p className="m-0 text-sm">Looking for templates that come close…</p>;
  if (list.isError) return <ErrorBanner error={list.error} onRetry={() => void list.refetch()} />;
  const close = nearbyTemplates(props.description, props.missing, list.data.templates);
  return (
    <div className="grid gap-1 text-sm">
      {close.length === 0 ? (
        <p className="m-0">No template comes close.</p>
      ) : (
        <>
          <h3 className="m-0 text-sm">Templates that come close</h3>
          <ul className="m-0 grid gap-1 pl-5">
            {close.map((t) => (
              <li key={t.id}>
                <a href={hrefFor({ name: 'template_use', templateId: t.id })}>{t.name}</a>
                {t.description !== null && (
                  <span className="text-fg-muted">{` · ${t.description}`}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="m-0">
        Change the description and try again, or{' '}
        <a href={hrefFor({ name: 'templates' })}>browse all templates</a>.
      </p>
    </div>
  );
}
