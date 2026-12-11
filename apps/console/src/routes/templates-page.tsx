import { FeatureOff } from '../components/feature-off.js';
import { Dialog } from '@base-ui/react/dialog';
import { useId, useState, type JSX } from 'react';
import type { TemplateSummary } from '@relay/contract';
import {
  NO_FILTER,
  groupTemplates,
  matchesFilter,
  stepTypesOf,
  triggerOptions,
  unavailableReason,
  type CatalogTypes,
  type TemplateFilter,
} from '../app/templates.js';
import { Button, buttonClass } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { aiProviderMissing } from '../app/ai-setup.js';
import { useRouteChoices } from '../hooks/use-ai-settings.js';
import { useCatalog } from '../hooks/use-catalog.js';
import {
  aiGatewayEnabled,
  templatesEnabled,
  useBootFlags,
  useBootFlagsQuery,
} from '../hooks/use-profile.js';
import { thumbnailUrl, useTemplate, useTemplates } from '../hooks/use-templates.js';
import { hrefFor } from '../app/router.js';
import { Narration } from '../narrator/narration.js';
import { PageHeader } from '../components/page-header.js';
import { TryIt } from './template-try-it.js';

const SMALL = 'px-2! py-0.5! text-xs';
const CONTROL = 'font-sans text-sm normal-case tracking-normal text-fg';

/** `#/templates`: the template gallery (REQ-342). */
export function TemplatesPage(): JSX.Element {
  const flags = useBootFlagsQuery();
  return (
    <section aria-labelledby="templates-title" className="grid min-w-0 content-start gap-4">
      <PageHeader
        titleId="templates-title"
        title="Templates"
        eyebrow="Build · Tested on sample data"
        actions={
          <a
            href={hrefFor({ name: 'describe' })}
            className={buttonClass('secondary', 'no-underline')}
          >
            Describe it instead
          </a>
        }
      />
      <p className="m-0 -mt-2 max-w-prose text-sm text-fg-muted">
        Ready-made workflows. Preview what one does and try it on its sample data before you use it.
        Trying one runs nothing for real.
      </p>
      {flags.isPending ? (
        <Loading />
      ) : flags.isError ? (
        <ErrorBanner error={flags.error} onRetry={() => void flags.refetch()} />
      ) : templatesEnabled(flags.data) ? (
        <Gallery />
      ) : (
        <FeatureOff
          name="Templates"
          what="Ready-made workflows you can preview, try on sample data and copy into a draft."
        >
          Templates are off. They need the production profile with RELAY_TEMPLATES on.
        </FeatureOff>
      )}
    </section>
  );
}

function Gallery(): JSX.Element {
  const list = useTemplates();
  const catalog = useCatalog();
  const boot = useBootFlags();
  // Routes are served only with the gateway and provider connections on; elsewhere AI steps use
  // the worker's own model, which the deployment sets, so there is nothing to warn about.
  const routesOn =
    aiGatewayEnabled(boot) &&
    boot?.flags.some(({ name, value }) => name === 'RELAY_PROVIDER_CONNECTIONS' && value) === true;
  const choices = useRouteChoices(routesOn);
  const needsAi = routesOn && aiProviderMissing(choices.fallback.data, choices.routes.data);
  const [filter, setFilterState] = useState<TemplateFilter>(NO_FILTER);
  // Counts trigger and step filter changes, so the grid cross-fades once per pick (D-2277); typing
  // in the search box filters in place.
  const [swaps, setSwaps] = useState(0);
  const setFilter = (next: TemplateFilter): void => {
    if (next.trigger !== filter.trigger || next.uses !== filter.uses) setSwaps((n) => n + 1);
    setFilterState(next);
  };
  const [open, setOpen] = useState<TemplateSummary | null>(null);
  const searchId = useId();
  if (list.isPending || catalog.isPending) return <Loading />;
  if (list.isError) return <ErrorBanner error={list.error} onRetry={() => void list.refetch()} />;
  const all = list.data.templates;
  if (all.length === 0) {
    return (
      <EmptyState title="No templates">
        <p>This deployment ships no templates.</p>
      </EmptyState>
    );
  }
  const shown = all.filter((t) => matchesFilter(t, filter));
  return (
    <>
      {catalog.isError && (
        <p className="m-0 flex flex-wrap items-center gap-2 text-sm text-warning-text">
          Couldn&apos;t read this deployment&apos;s steps, so the cards don&apos;t say which
          templates it can run.
          <Button variant="secondary" className={SMALL} onClick={() => void catalog.refetch()}>
            Check again
          </Button>
        </p>
      )}
      <Filters
        filter={filter}
        searchId={searchId}
        triggers={triggerOptions(all)}
        stepTypes={stepTypesOf(all)}
        onChange={setFilter}
        count={shown.length}
      />
      {shown.length === 0 ? (
        <EmptyState
          title="No matching templates"
          action={
            <Button
              variant="secondary"
              onClick={() => {
                setFilter(NO_FILTER);
                // The button goes away with the empty state, so focus lands on the search box.
                document.getElementById(searchId)?.focus();
              }}
            >
              Clear filters
            </Button>
          }
        >
          <p>Nothing matches these filters.</p>
        </EmptyState>
      ) : (
        <div
          key={swaps}
          data-template-grid=""
          className={swaps === 0 ? 'grid gap-3' : 'grid-swap grid gap-3'}
        >
          {groupTemplates(shown).map((group) => (
            <Category
              key={group.title}
              title={group.title}
              showcase={group.showcase}
              templates={group.templates}
              catalog={catalog.isError ? null : catalog.data}
              needsAi={needsAi}
              onPreview={setOpen}
            />
          ))}
        </div>
      )}
      {open !== null && (
        <Preview
          summary={open}
          onClose={() => {
            setOpen(null);
          }}
        />
      )}
    </>
  );
}

function Filters(props: {
  filter: TemplateFilter;
  searchId: string;
  triggers: readonly { trigger: string; title: string }[];
  stepTypes: readonly string[];
  count: number;
  onChange: (next: TemplateFilter) => void;
}): JSX.Element {
  const { filter, onChange } = props;
  return (
    <div role="search" aria-label="Filter templates" className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 label-caps text-fg-muted">
        Search
        <input
          id={props.searchId}
          type="search"
          className={CONTROL}
          value={filter.q}
          onChange={(e) => {
            onChange({ ...filter, q: e.currentTarget.value });
          }}
        />
      </label>
      <label className="grid gap-1 label-caps text-fg-muted">
        Starts
        <select
          className={CONTROL}
          value={filter.trigger}
          onChange={(e) => {
            onChange({ ...filter, trigger: e.currentTarget.value });
          }}
        >
          <option value="">Any way</option>
          {props.triggers.map((c) => (
            <option key={c.trigger} value={c.trigger}>
              {c.title}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1 label-caps text-fg-muted">
        Uses step
        <select
          className={CONTROL}
          value={filter.uses}
          onChange={(e) => {
            onChange({ ...filter, uses: e.currentTarget.value });
          }}
        >
          <option value="">Any step</option>
          {props.stepTypes.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
      </label>
      <p aria-live="polite" className="m-0 text-sm text-fg-muted">
        {`${String(props.count)} ${props.count === 1 ? 'template' : 'templates'}`}
      </p>
    </div>
  );
}

function Category(props: {
  title: string;
  templates: readonly TemplateSummary[];
  /** Null when the catalog couldn't be read: no card is disabled on a guess. */
  catalog: CatalogTypes | null;
  showcase: boolean;
  /** The workspace has no AI provider set up for new AI steps. */
  needsAi: boolean;
  onPreview: (t: TemplateSummary) => void;
}): JSX.Element {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid gap-2">
      <h2 id={id} className="m-0 text-base">
        {props.title}
      </h2>
      {props.showcase && (
        <p className="m-0 max-w-prose text-sm text-fg-muted">
          Start here: each one shows a thing Relay is built to get right, on sample data you can
          try.
        </p>
      )}
      <ul
        role="list"
        className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3 p-0"
      >
        {props.templates.map((t) => (
          <Card
            key={t.id}
            template={t}
            reason={props.catalog === null ? null : unavailableReason(t, props.catalog)}
            needsAi={props.needsAi && t.step_types.includes('ai')}
            onPreview={props.onPreview}
          />
        ))}
      </ul>
    </section>
  );
}

function Card(props: {
  template: TemplateSummary;
  reason: string | null;
  needsAi: boolean;
  onPreview: (t: TemplateSummary) => void;
}): JSX.Element {
  const { template: t, reason } = props;
  const id = useId();
  const steps = `${String(t.step_count)} ${t.step_count === 1 ? 'step' : 'steps'}`;
  return (
    <li>
      <article
        aria-labelledby={`${id}-name`}
        className="card-lift grid h-full grid-rows-[auto_1fr] overflow-hidden rounded-control border border-border bg-surface"
      >
        {/* The SVG carries its own title; the card's heading names it, so the picture is decorative. */}
        <div className="dot-grid border-b border-border bg-subtle px-3 py-2">
          <img
            src={thumbnailUrl(t.id)}
            alt=""
            width={336}
            height={230}
            loading="lazy"
            className="mx-auto h-auto max-h-36 w-full object-contain"
          />
        </div>
        {/* A flex column, so mt-auto pushes the actions to the card's last row. */}
        <div className="flex h-full flex-col gap-2 p-3.5">
          <h3 id={`${id}-name`} className="m-0 text-sm font-semibold">
            {t.name}
          </h3>
          {t.showcase !== null ? (
            <p className="m-0 line-clamp-3 text-sm text-fg-muted">{t.showcase.story}</p>
          ) : (
            t.description !== null && (
              <p className="m-0 line-clamp-3 text-sm text-fg-muted">{t.description}</p>
            )
          )}
          <p className="m-0 font-mono text-xs text-fg-muted">{`${steps} · starts ${t.trigger_type}`}</p>
          {t.source === 'workspace' ? (
            <p className="m-0 text-xs text-fg-muted">
              Saved in this workspace, with its secrets stripped and its samples anonymised.
            </p>
          ) : (
            t.samples.length > 0 && <TestsPass count={t.samples.length} />
          )}
          {props.needsAi && (
            <p id={`${id}-ai`} className="m-0 text-sm text-warning-text">
              Needs an AI provider. An admin adds a provider key and picks a default route in{' '}
              <a href={hrefFor({ name: 'settings', page: 'ai' })}>Admin &gt; AI</a>.
            </p>
          )}
          {reason !== null && (
            <p id={`${id}-reason`} className="m-0 text-sm text-warning-text">
              {reason}
            </p>
          )}
          <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
            <Button
              variant="secondary"
              className={SMALL}
              aria-disabled={reason !== null}
              aria-describedby={reason === null ? undefined : `${id}-reason`}
              onClick={() => {
                if (reason === null) props.onPreview(t);
              }}
            >
              Preview <span className="sr-only">{t.name}</span>
            </Button>
            {reason === null && (
              <a
                href={hrefFor({ name: 'template_use', templateId: t.id })}
                aria-describedby={props.needsAi ? `${id}-ai` : undefined}
                className={buttonClass('primary', `${SMALL} no-underline`)}
              >
                Use this template <span className="sr-only">{t.name}</span>
              </a>
            )}
          </div>
        </div>
      </article>
    </li>
  );
}

/**
 * Every sample of every shipped template is simulated in the repo's test suite and must end as it
 * says, so a template whose samples fail can't ship (REQ-344). The badge states that, no more.
 */
function TestsPass(props: { count: number }): JSX.Element {
  const samples = `${String(props.count)} ${props.count === 1 ? 'sample' : 'samples'}`;
  return (
    <p className="m-0 justify-self-start rounded-control bg-success-subtle px-2 py-0.5 text-xs text-success-text">
      {`Tests pass: ${samples} end as expected in the simulator`}
    </p>
  );
}

function Preview(props: { summary: TemplateSummary; onClose: () => void }): JSX.Element {
  const { summary } = props;
  const detail = useTemplate(summary.id);
  return (
    <Dialog.Root
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="scrim-fade fixed inset-0 scrim" />
        <Dialog.Popup className="sheet-slide fixed top-0 right-0 grid h-full w-[36rem] max-w-full content-start gap-3 overflow-y-auto rounded-dialog border-l border-border-strong bg-surface p-4 text-fg">
          <Dialog.Title className="m-0 text-lg">{summary.name}</Dialog.Title>
          <Dialog.Description className="m-0 text-sm text-fg-muted">
            {summary.description ?? 'A ready-made workflow.'}
          </Dialog.Description>
          {detail.isPending ? (
            <Loading />
          ) : detail.isError ? (
            <ErrorBanner error={detail.error} onRetry={() => void detail.refetch()} />
          ) : (
            <Narration definition={detail.data.definition} level={3} />
          )}
          {summary.fields.length > 0 && (
            <section aria-label="What you can set" className="grid gap-1 text-sm">
              <h3 className="m-0 text-base">What you can set</h3>
              <ul className="m-0 pl-5">
                {summary.fields.map((f) => (
                  <li key={f.pointer}>{f.label}</li>
                ))}
              </ul>
            </section>
          )}
          <TryIt summary={summary} />
          <div className="flex flex-wrap gap-2">
            <a
              href={hrefFor({ name: 'template_use', templateId: summary.id })}
              className={buttonClass('primary', 'no-underline')}
            >
              Use this template
            </a>
            <Dialog.Close className={buttonClass('secondary')}>Close</Dialog.Close>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
