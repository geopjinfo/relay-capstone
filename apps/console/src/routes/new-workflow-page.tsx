import type { JSX } from 'react';
import { hrefFor } from '../app/router.js';
import { groupTemplates } from '../app/templates.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { nlCompilerEnabled, templatesEnabled, useBootFlagsQuery } from '../hooks/use-profile.js';
import { useTemplates } from '../hooks/use-templates.js';
import { useStartBlank } from './use-new-workflow.js';

const SECTION = 'grid content-start gap-2';

/** `#/new`: start a workflow from a showcase template, a description or nothing (REQ-519). */
export function NewWorkflowPage(): JSX.Element {
  const flags = useBootFlagsQuery();
  return (
    <section aria-labelledby="new-workflow-title" className="grid content-start gap-4">
      <p className="m-0 text-sm">
        <a href={hrefFor({ name: 'workflows' })}>Workflows</a>
      </p>
      <h1 id="new-workflow-title">New workflow</h1>
      {flags.isPending ? (
        <Loading />
      ) : flags.isError ? (
        <ErrorBanner error={flags.error} onRetry={() => void flags.refetch()} />
      ) : (
        <>
          <FromTemplate on={templatesEnabled(flags.data)} />
          <DescribeIt on={nlCompilerEnabled(flags.data)} />
          <Blank />
        </>
      )}
    </section>
  );
}

function FromTemplate(props: { on: boolean }): JSX.Element {
  return (
    <section aria-labelledby="new-from-template" className={SECTION}>
      <h2 id="new-from-template">From a template</h2>
      {props.on ? (
        <Showcases />
      ) : (
        <p className="m-0">
          Templates are off. They need the production profile with RELAY_TEMPLATES on.
        </p>
      )}
    </section>
  );
}

function Showcases(): JSX.Element {
  // Only mounted with templates on, so a deployment without them never asks for the list.
  const list = useTemplates();
  if (list.isPending) return <Loading />;
  if (list.isError) return <ErrorBanner error={list.error} onRetry={() => void list.refetch()} />;
  const showcases = groupTemplates(list.data.templates).find((g) => g.showcase)?.templates ?? [];
  return (
    <>
      {showcases.length === 0 ? (
        <p className="m-0">No showcase template can run on this deployment.</p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {showcases.map((t) => (
            <li key={t.id} className="grid gap-1">
              <a href={hrefFor({ name: 'template_use', templateId: t.id })}>{t.name}</a>
              {t.showcase !== null && (
                <p className="m-0 text-sm text-fg-muted">{t.showcase.story}</p>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="m-0">
        <a href={hrefFor({ name: 'templates' })}>Browse all templates</a>
      </p>
    </>
  );
}

function DescribeIt(props: { on: boolean }): JSX.Element {
  return (
    <section aria-labelledby="new-describe" className={SECTION}>
      <h2 id="new-describe">Describe it</h2>
      {props.on ? (
        <p className="m-0">
          <a href={hrefFor({ name: 'describe' })}>Describe it in plain English</a>. The draft opens
          in the builder with the steps it wrote marked as AI drafted, unpublished.
        </p>
      ) : (
        <p className="m-0">
          Drafting from a description is off. It needs the production profile with
          NL_COMPILER_ENABLED on.
        </p>
      )}
    </section>
  );
}

function Blank(): JSX.Element {
  const create = useStartBlank();
  return (
    <section aria-labelledby="new-blank" className={SECTION}>
      <h2 id="new-blank">Blank</h2>
      <p className="m-0">An empty workflow with a manual trigger, stored as a draft.</p>
      <div>
        {/* Never disabled: a button disabled under focus drops focus to the page. */}
        <Button variant="secondary" aria-disabled={create.pending} onClick={create.start}>
          {create.pending ? 'Starting…' : 'Start blank'}
        </Button>
      </div>
      <p role="status" className="m-0 text-sm">
        {create.pending && 'Creating the workflow.'}
      </p>
      {create.error !== null && <ErrorBanner error={create.error} />}
    </section>
  );
}
