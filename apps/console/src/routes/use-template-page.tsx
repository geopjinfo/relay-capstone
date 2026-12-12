import { useEffect, useId, useRef, useState, type ChangeEvent, type JSX } from 'react';
import type { TemplateDetail, TemplateInstantiateResponse } from '@relay/contract';
import { hrefFor } from '../app/router.js';
import { TEMPLATE_DRAFT_CREATION, confirmLeavingDuringDraftCreation } from '../app/settings.js';
import {
  beforePublish,
  credentialSummary,
  hasWebhookSecret,
  initialDraft,
  requestOf,
  type CredentialSource,
  type FieldDraft,
  type Problems,
  type UseDraft,
} from '../app/template-use.js';
import { Button, buttonClass } from '../components/button.js';
import { CopyButton } from '../components/copy-button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { useCredentialNavigationGuard } from '../hooks/use-credential-navigation-guard.js';
import { secretsEnabled, templatesEnabled, useBootFlagsQuery } from '../hooks/use-profile.js';
import { useInstantiateTemplate, useTemplate } from '../hooks/use-templates.js';
import { TryIt } from './template-try-it.js';

const LABEL = 'grid gap-1 text-sm font-medium';
const INPUT = 'font-sans text-sm text-fg';
const STEP = 'grid gap-2 rounded-control border p-3';

/** `#/templates/{id}/use`: name, settings, secret, a sample and review, ending in a draft (REQ-343). */
export function UseTemplatePage(props: { templateId: string }): JSX.Element {
  const flags = useBootFlagsQuery();
  return (
    <section aria-labelledby="use-template-title" className="grid content-start gap-3">
      <p className="m-0 text-sm">
        <a href={hrefFor({ name: 'templates' })}>Templates</a>
      </p>
      {flags.isPending ? (
        <>
          <h1 id="use-template-title">Use a template</h1>
          <Loading />
        </>
      ) : flags.isError ? (
        <ErrorBanner error={flags.error} onRetry={() => void flags.refetch()} />
      ) : templatesEnabled(flags.data) ? (
        <Wizard templateId={props.templateId} secrets={secretsEnabled(flags.data)} />
      ) : (
        <>
          <h1 id="use-template-title">Use a template</h1>
          <p className="m-0">
            Templates are off. They need the production profile with RELAY_TEMPLATES on.
          </p>
        </>
      )}
    </section>
  );
}

function Wizard(props: { templateId: string; secrets: boolean }): JSX.Element {
  const detail = useTemplate(props.templateId);
  if (detail.isPending) {
    return (
      <>
        <h1 id="use-template-title">Use a template</h1>
        <Loading />
      </>
    );
  }
  if (detail.isError) {
    return (
      <>
        <h1 id="use-template-title">Use a template</h1>
        <ErrorBanner error={detail.error} onRetry={() => void detail.refetch()} />
      </>
    );
  }
  return <Form template={detail.data} secrets={props.secrets} />;
}

function Form(props: { template: TemplateDetail; secrets: boolean }): JSX.Element {
  const t = props.template;
  const [draft, setDraft] = useState<UseDraft>(() => initialDraft(t));
  const [problems, setProblems] = useState<Problems>({});
  const [made, setMade] = useState<TemplateInstantiateResponse | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The one-time secret goes to page state only while this page still shows.
  const create = useInstantiateTemplate(t.id, (result) => {
    if (mounted.current) setMade(result);
  });
  useCredentialNavigationGuard(TEMPLATE_DRAFT_CREATION, confirmLeavingDuringDraftCreation);
  const ids = useId();
  const summary = useRef<HTMLDivElement>(null);
  const shown = Object.keys(problems).length;
  // Focus the summary after a refused submit only, never while a field is being fixed.
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals > 0) summary.current?.focus();
  }, [refusals]);
  // The pending flag reaches this render a tick late; the ref stops a second send at once.
  const sending = useRef(false);

  if (made !== null) return <Created template={t} made={made} />;

  // A field's problem goes once the field changes, so the alert never counts fixed ones.
  const settle = (key: string): void => {
    setProblems((p) => {
      if (p[key] === undefined) return p;
      return Object.fromEntries(Object.entries(p).filter(([k]) => k !== key));
    });
  };
  const setField = (
    pointer: string,
    change: Partial<Pick<FieldDraft, 'text' | 'source'>>,
  ): void => {
    settle(pointer);
    setDraft((d) => ({
      ...d,
      fields: d.fields.map((f) => (f.pointer === pointer ? { ...f, ...change } : f)),
    }));
  };
  const fieldId = (key: string) => `${ids}-${key.replaceAll('/', '_')}`;
  const describedBy = (key: string) =>
    problems[key] === undefined ? undefined : `${fieldId(key)}-problem`;
  const problemOf = (key: string) =>
    problems[key] === undefined ? null : (
      <span id={`${fieldId(key)}-problem`} className="text-sm font-normal text-danger-text">
        {problems[key]}
      </span>
    );

  const submit = (): void => {
    // Enter or a second click while sending would make a second draft with its own secret.
    if (sending.current || create.isPending) return;
    const built = requestOf(t, draft);
    if (!built.ok) {
      setProblems(built.problems);
      setRefusals((n) => n + 1);
      return;
    }
    setProblems({});
    sending.current = true;
    create.mutate(built.body, {
      onSettled: () => {
        sending.current = false;
      },
    });
  };

  return (
    <form
      noValidate
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h1 id="use-template-title">{`Use ${t.name}`}</h1>
      <p className="m-0 max-w-prose text-sm text-fg-muted">
        This makes a draft workflow from the template. Nothing runs until you publish it from the
        builder.
      </p>
      {shown > 0 && (
        <div ref={summary} tabIndex={-1} role="alert" className="text-sm text-danger-text">
          {`Fix ${String(shown)} ${shown === 1 ? 'thing' : 'things'} before creating the draft.`}
        </div>
      )}
      <ol className="m-0 grid list-none gap-3 p-0">
        <li>
          <fieldset className={STEP}>
            <legend className="font-medium">Name</legend>
            <div className="grid gap-1">
              <label className={LABEL}>
                Workflow name
                <input
                  id={fieldId('name')}
                  className={INPUT}
                  value={draft.name}
                  aria-invalid={problems['name'] !== undefined}
                  aria-describedby={describedBy('name')}
                  onChange={(e) => {
                    const name = e.currentTarget.value;
                    settle('name');
                    setDraft((d) => ({ ...d, name }));
                  }}
                />
              </label>
              {problemOf('name')}
            </div>
            <div className="grid gap-1">
              <label className={LABEL}>
                Workflow id (optional)
                <input
                  id={fieldId('id')}
                  className={INPUT}
                  value={draft.id}
                  placeholder={t.id}
                  aria-invalid={problems['id'] !== undefined}
                  aria-describedby={`${fieldId('id')}-hint${problems['id'] === undefined ? '' : ` ${fieldId('id')}-problem`}`}
                  onChange={(e) => {
                    const id = e.currentTarget.value;
                    settle('id');
                    setDraft((d) => ({ ...d, id }));
                  }}
                />
              </label>
              <span id={`${fieldId('id')}-hint`} className="text-xs font-normal text-fg-muted">
                {`Left blank, it is ${t.id}, or ${t.id}_2 and so on if that is taken.`}
              </span>
              {problemOf('id')}
            </div>
          </fieldset>
        </li>
        {draft.fields.length > 0 && (
          <li>
            <fieldset className={STEP}>
              <legend className="font-medium">Settings</legend>
              {draft.fields.map((f) => (
                <FieldInput
                  key={f.pointer}
                  field={f}
                  id={fieldId(f.pointer)}
                  problem={problems[f.pointer]}
                  secrets={props.secrets}
                  onChange={(text) => {
                    setField(f.pointer, { text });
                  }}
                  onSource={(source) => {
                    setField(f.pointer, { source, text: '' });
                  }}
                />
              ))}
            </fieldset>
          </li>
        )}
        {hasWebhookSecret(t) && (
          <li>
            <SecretStep
              draft={draft}
              id={fieldId('secret')}
              problem={problems['secret']}
              onChange={(secret) => {
                settle('secret');
                setDraft((d) => ({ ...d, secret }));
              }}
            />
          </li>
        )}
        {t.samples.length > 0 && (
          <li>
            <TryIt summary={t} level={2} />
          </li>
        )}
        <li>
          <section aria-labelledby={`${ids}-review`} className={STEP}>
            <h2 id={`${ids}-review`} className="m-0 text-base">
              Review
            </h2>
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              <dt className="text-fg-muted">Name</dt>
              <dd className="m-0">{draft.name.trim() === '' ? 'Not set' : draft.name.trim()}</dd>
              <dt className="text-fg-muted">Id</dt>
              <dd className="m-0">
                {draft.id.trim() === '' ? `${t.id} (or the next free one)` : draft.id.trim()}
              </dd>
              {draft.fields.map((f) => (
                <FieldReview key={f.pointer} field={f} />
              ))}
              {hasWebhookSecret(t) && (
                <>
                  <dt className="text-fg-muted">Webhook secret</dt>
                  <dd className="m-0">
                    {draft.secret.mode === 'generate' ? 'Relay makes one' : 'Your own'}
                  </dd>
                </>
              )}
            </dl>
            {create.isError && <ErrorBanner error={create.error} />}
            <Button type="submit" className="justify-self-start" aria-disabled={create.isPending}>
              {create.isPending ? 'Creating the draft…' : 'Create draft'}
            </Button>
          </section>
        </li>
      </ol>
    </form>
  );
}

function FieldInput(props: {
  field: FieldDraft;
  id: string;
  problem: string | undefined;
  secrets: boolean;
  onChange: (text: string) => void;
  onSource: (source: CredentialSource) => void;
}): JSX.Element {
  const { field: f, id } = props;
  const problemId = `${id}-problem`;
  const common = {
    id,
    'aria-invalid': props.problem !== undefined,
    'aria-describedby': props.problem === undefined ? undefined : problemId,
  };
  const problem =
    props.problem === undefined ? null : (
      <span id={problemId} className="text-sm font-normal text-danger-text">
        {props.problem}
      </span>
    );
  if (f.kind === 'credential') {
    return <CredentialInput {...props} problemNode={problem} />;
  }
  if (f.kind === 'boolean') {
    return (
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          {...common}
          type="checkbox"
          checked={f.text === 'true'}
          onChange={(e) => {
            props.onChange(String(e.currentTarget.checked));
          }}
        />
        {f.label}
      </label>
    );
  }
  return (
    <div className="grid gap-1">
      <label className={LABEL}>
        {f.label}
        {f.kind === 'json' ? (
          <textarea
            {...common}
            className={`${INPUT} font-mono`}
            rows={4}
            value={f.text}
            onChange={(e) => {
              props.onChange(e.currentTarget.value);
            }}
          />
        ) : (
          <input
            {...common}
            className={INPUT}
            type={f.kind === 'number' ? 'number' : 'text'}
            step={f.kind === 'number' ? (f.integer === true ? 1 : 'any') : undefined}
            value={f.text}
            onChange={(e) => {
              props.onChange(e.currentTarget.value);
            }}
          />
        )}
      </label>
      {problem}
    </div>
  );
}

function FieldReview(props: { field: FieldDraft }): JSX.Element {
  const f = props.field;
  const shown = f.kind === 'credential' ? credentialSummary(f) : f.text === '' ? 'Empty' : f.text;
  return (
    <>
      <dt className="text-fg-muted">{f.label}</dt>
      <dd className="m-0 break-all">{shown}</dd>
    </>
  );
}

/**
 * A header the template ships redacted (REQ-344): required, masked, and with RELAY_SECRETS on it
 * can name a stored secret instead, so the token never sits in the workflow.
 */
function CredentialInput(props: {
  field: FieldDraft;
  id: string;
  problem: string | undefined;
  secrets: boolean;
  onChange: (text: string) => void;
  onSource: (source: CredentialSource) => void;
  problemNode: JSX.Element | null;
}): JSX.Element {
  const { field: f, id } = props;
  const stored = f.source === 'secret';
  const header = (f.pointer.split('/').at(-1) ?? '').replaceAll('~1', '/').replaceAll('~0', '~');
  // A saved template can strip a value that isn't a header (a query parameter, say; REQ-345).
  const isHeader = f.header !== false;
  const hint = `${id}-hint`;
  // Every credential has these controls, so name each for its field in a screen reader's list.
  const of = (
    <>
      {' '}
      <span className="sr-only">{`for ${f.label}`}</span>
    </>
  );
  const input = {
    id,
    required: true,
    className: INPUT,
    value: f.text,
    'aria-invalid': props.problem !== undefined,
    'aria-describedby': props.problem === undefined ? hint : `${hint} ${id}-problem`,
    onChange: (e: ChangeEvent<HTMLInputElement>) => {
      props.onChange(e.currentTarget.value);
    },
  };
  return (
    <fieldset className="grid gap-1 border-0 p-0">
      <legend className="text-sm font-medium">{f.label}</legend>
      {props.secrets && isHeader && (
        <div className="flex flex-wrap gap-3 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={`${id}-source`}
              checked={!stored}
              onChange={() => {
                props.onSource('token');
              }}
            />
            Paste the token
            {of}
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={`${id}-source`}
              checked={stored}
              onChange={() => {
                props.onSource('secret');
              }}
            />
            Use a stored secret
            {of}
          </label>
        </div>
      )}
      {stored ? (
        <label className={LABEL}>
          Stored secret name
          {of}
          <input {...input} autoComplete="off" spellCheck={false} />
        </label>
      ) : (
        <label className={LABEL}>
          {isHeader ? 'Header value (hidden as you type)' : 'Value (hidden as you type)'}
          {of}
          {/* A vendor's token, not a console password: keep password managers from saving or
          generating one. */}
          <input
            {...input}
            type="password"
            autoComplete="off"
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
          />
        </label>
      )}
      <span id={hint} className="text-xs font-normal text-fg-muted">
        {!isHeader
          ? 'The value this template stripped when it was saved.'
          : stored
            ? `The secret holds the whole ${header} header value, as the service expects it.`
            : `The whole ${header} header value, as the service expects it.`}
      </span>
      {props.problemNode}
    </fieldset>
  );
}

function SecretStep(props: {
  draft: UseDraft;
  id: string;
  problem: string | undefined;
  onChange: (secret: UseDraft['secret']) => void;
}): JSX.Element {
  const { secret } = props.draft;
  const own = secret.mode === 'own' ? secret.value : '';
  return (
    <fieldset className={STEP}>
      <legend className="font-medium">Webhook secret</legend>
      <p className="m-0 text-sm text-fg-muted">
        Senders put this secret in the X-Relay-Secret header. Anyone who can edit this workflow can
        replace it, but nobody can read it back, so keep your own copy.
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={`${props.id}-mode`}
          checked={secret.mode === 'generate'}
          onChange={() => {
            props.onChange({ mode: 'generate' });
          }}
        />
        Make one for me (shown once, after the draft is created)
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={`${props.id}-mode`}
          checked={secret.mode === 'own'}
          onChange={() => {
            props.onChange({ mode: 'own', value: own });
          }}
        />
        Use my own
      </label>
      {secret.mode === 'own' && (
        <label className={LABEL}>
          Your secret (16 to 256 characters)
          <input
            id={props.id}
            type="password"
            autoComplete="new-password"
            className={INPUT}
            value={own}
            aria-invalid={props.problem !== undefined}
            aria-describedby={props.problem === undefined ? undefined : `${props.id}-problem`}
            onChange={(e) => {
              props.onChange({ mode: 'own', value: e.currentTarget.value });
            }}
          />
        </label>
      )}
      {secret.mode === 'own' && props.problem !== undefined && (
        <span id={`${props.id}-problem`} className="text-sm text-danger-text">
          {props.problem}
        </span>
      )}
    </fieldset>
  );
}

function Created(props: {
  template: TemplateDetail;
  made: TemplateInstantiateResponse;
}): JSX.Element {
  const { workflow, webhook_secret: secret } = props.made;
  const hookUrl = `${window.location.origin}/hooks/${encodeURIComponent(workflow.id)}`;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <div className="grid gap-3">
      <h1 id="use-template-title" ref={heading} tabIndex={-1}>
        Draft created
      </h1>
      <p className="m-0">
        {`${workflow.name} is a draft with the id ${workflow.id}. It hasn't been published, so nothing runs yet.`}
      </p>
      {workflow.trigger_type === 'webhook' && (
        <p className="m-0 flex flex-wrap items-center gap-2 text-sm">
          {`Webhook URL: ${hookUrl}`}
          <CopyButton value={hookUrl} label="Copy the webhook URL" />
        </p>
      )}
      {secret !== null && (
        <section
          aria-labelledby="secret-title"
          className="grid gap-2 rounded-control border border-warning-solid p-3"
        >
          <h2 id="secret-title" className="m-0 text-base">
            Webhook secret
          </h2>
          <p className="m-0 text-sm">Copy it now. Relay won&apos;t show it again.</p>
          <code className="font-mono text-sm break-all">{secret}</code>
          <CopyButton value={secret} label="Copy the webhook secret" />
        </section>
      )}
      <section aria-labelledby="before-publish-title" className="grid gap-2">
        <h2 id="before-publish-title" className="m-0 text-base">
          Before you publish
        </h2>
        <ul className="m-0 grid gap-1 pl-5 text-sm">
          {beforePublish(props.template, secret !== null).map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </section>
      <div className="flex flex-wrap gap-2">
        <a
          href={hrefFor({ name: 'builder', workflowId: workflow.id })}
          className={buttonClass('primary', 'no-underline')}
        >
          Open the draft in the builder
        </a>
        <a
          href={hrefFor({ name: 'templates' })}
          className={buttonClass('secondary', 'no-underline')}
        >
          Back to templates
        </a>
      </div>
    </div>
  );
}
