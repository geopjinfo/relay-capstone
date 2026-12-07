import { Dialog } from '@base-ui/react/dialog';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import type { SimulationEvent, TemplateSummary } from '@relay/contract';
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
import { useCatalog } from '../hooks/use-catalog.js';
import { templatesEnabled, useBootFlagsQuery } from '../hooks/use-profile.js';
import { thumbnailUrl, useTemplate, useTemplates, useTryTemplate } from '../hooks/use-templates.js';
import { describeEvent } from '../narrator/describe-event.js';
import { Narration } from '../narrator/narration.js';

const SMALL = 'px-2! py-0.5! text-xs';
// Button styles only the native disabled state; these controls stay focusable, so say it visibly.
const INERT =
  'aria-disabled:cursor-not-allowed aria-disabled:border-border aria-disabled:bg-subtle aria-disabled:text-fg-subtle';
const PLAYBACK_MS = 700;
const CONTROL = 'font-sans text-sm normal-case tracking-normal text-fg';

/** `#/templates`: the template gallery (REQ-342). */
export function TemplatesPage(): JSX.Element {
  const flags = useBootFlagsQuery();
  return (
    <section aria-labelledby="templates-title" className="grid content-start gap-3">
      <h1 id="templates-title">Templates</h1>
      <p className="m-0 max-w-prose text-sm text-fg-muted">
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
        <p className="m-0">
          Templates are off. They need the production profile with RELAY_TEMPLATES on.
        </p>
      )}
    </section>
  );
}

function Gallery(): JSX.Element {
  const list = useTemplates();
  const catalog = useCatalog();
  const [filter, setFilter] = useState<TemplateFilter>(NO_FILTER);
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
        groupTemplates(shown).map((group) => (
          <Category
            key={group.title}
            title={group.title}
            templates={group.templates}
            catalog={catalog.isError ? null : catalog.data}
            onPreview={setOpen}
          />
        ))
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
  onPreview: (t: TemplateSummary) => void;
}): JSX.Element {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid gap-2">
      <h2 id={id} className="m-0 text-base">
        {props.title}
      </h2>
      <ul role="list" className="m-0 grid list-none gap-3 p-0 md:grid-cols-2 xl:grid-cols-3">
        {props.templates.map((t) => (
          <Card
            key={t.id}
            template={t}
            reason={props.catalog === null ? null : unavailableReason(t, props.catalog)}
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
  onPreview: (t: TemplateSummary) => void;
}): JSX.Element {
  const { template: t, reason } = props;
  const id = useId();
  const steps = `${String(t.step_count)} ${t.step_count === 1 ? 'step' : 'steps'}`;
  return (
    <li>
      <article
        aria-labelledby={`${id}-name`}
        className="grid h-full content-start gap-2 rounded-control border border-border bg-surface p-3"
      >
        {/* The SVG carries its own title; the card's heading names it, so the picture is decorative. */}
        <img
          src={thumbnailUrl(t.id)}
          alt=""
          width={336}
          height={230}
          loading="lazy"
          className="h-auto w-full"
        />
        <h3 id={`${id}-name`} className="m-0 text-base">
          {t.name}
        </h3>
        {t.description !== null && <p className="m-0 text-sm">{t.description}</p>}
        <p className="m-0 text-xs text-fg-muted">{`${steps} · starts ${t.trigger_type}`}</p>
        {reason !== null && (
          <p id={`${id}-reason`} className="m-0 text-sm text-warning-text">
            {reason}
          </p>
        )}
        <Button
          variant="secondary"
          className={`${SMALL} ${INERT} justify-self-start`}
          aria-disabled={reason !== null}
          aria-describedby={reason === null ? undefined : `${id}-reason`}
          onClick={() => {
            if (reason === null) props.onPreview(t);
          }}
        >
          Preview <span className="sr-only">{t.name}</span>
        </Button>
      </article>
    </li>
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
        <Dialog.Backdrop className="fixed inset-0 scrim" />
        <Dialog.Popup className="fixed top-0 right-0 grid h-full w-[36rem] max-w-full content-start gap-3 overflow-y-auto rounded-dialog border-l border-border-strong bg-surface p-4 text-fg">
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
          <Dialog.Close className={`${buttonClass('secondary')} justify-self-start`}>
            Close
          </Dialog.Close>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type Trial =
  | { state: 'idle' }
  | { state: 'running'; sample: string }
  | { state: 'failed'; sample: string; message: string }
  | { state: 'done'; sample: string; events: SimulationEvent[] };

/** "Try it": a sample on the simulator, played back one event at a time (REQ-342). */
function TryIt(props: { summary: TemplateSummary }): JSX.Element {
  const tryTemplate = useTryTemplate();
  const [trial, setTrial] = useState<Trial>({ state: 'idle' });
  const [shown, setShown] = useState(0);
  const [playing, setPlaying] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const total = trial.state === 'done' ? trial.events.length : 0;
  const current = trial.state === 'done' ? trial.events[shown - 1] : undefined;
  const moving = playing && shown < total;
  useEffect(() => {
    if (!moving) return;
    const timer = setTimeout(() => {
      setShown((n) => n + 1);
    }, PLAYBACK_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [moving, shown]);

  const run = (sample: string): void => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setTrial({ state: 'running', sample });
    setPlaying(false);
    tryTemplate(props.summary.id, sample, controller.signal).then(
      (events) => {
        if (controller.signal.aborted) return;
        setTrial({ state: 'done', sample, events });
        setShown(events.length === 0 ? 0 : 1);
        setPlaying(true);
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        setTrial({
          state: 'failed',
          sample,
          message: err instanceof Error ? err.message : 'The simulation failed.',
        });
      },
    );
  };

  return (
    <section aria-labelledby="try-it-title" className="grid gap-2 rounded-control border p-3">
      <h3 id="try-it-title" className="m-0 text-base">
        Try it
      </h3>
      <p className="m-0 text-sm text-fg-muted">
        Runs a sample on stand-ins: no step reaches a real service and no model is called.
      </p>
      <ul role="list" className="m-0 grid list-none gap-1 p-0">
        {props.summary.samples.map((s) => (
          <li key={s.name} className="flex flex-wrap items-center gap-2 text-sm">
            <Button
              variant="secondary"
              className={`${SMALL} ${INERT}`}
              aria-disabled={trial.state === 'running'}
              aria-label={`Try ${s.name}`}
              onClick={() => {
                if (trial.state !== 'running') run(s.name);
              }}
            >
              {s.name}
            </Button>
            <span className="text-fg-muted">{`expected to end ${s.expected_status}`}</span>
          </li>
        ))}
      </ul>
      {/* Always mounted, so screen readers hear the first line as well as the later ones. */}
      <p aria-live="polite" className="m-0 text-sm">
        {trial.state === 'running'
          ? `Trying ${trial.sample}…`
          : trial.state === 'done'
            ? current === undefined
              ? `${trial.sample} gave no events to show.`
              : describeEvent(current)
            : ''}
      </p>
      {trial.state === 'failed' && (
        <p role="alert" className="m-0 text-sm text-danger-text">
          {`${trial.sample} couldn't be tried: ${trial.message}`}
        </p>
      )}
      {trial.state === 'done' && (
        <section aria-label={`Simulation of ${trial.sample}`} className="grid gap-2">
          <div role="group" aria-label="Playback" className="flex flex-wrap items-center gap-1">
            <Button
              variant="secondary"
              aria-disabled={total === 0}
              className={`${SMALL} ${INERT}`}
              onClick={() => {
                if (total === 0) return;
                if (!moving && shown >= total) setShown(1);
                setPlaying(!moving);
              }}
            >
              {moving ? 'Pause' : 'Play'}
            </Button>
            <Button
              variant="secondary"
              className={`${SMALL} ${INERT}`}
              aria-disabled={shown <= 1}
              onClick={() => {
                if (shown <= 1) return;
                setPlaying(false);
                setShown(shown - 1);
              }}
            >
              Previous
            </Button>
            <Button
              variant="secondary"
              className={`${SMALL} ${INERT}`}
              aria-disabled={shown >= total}
              onClick={() => {
                if (shown >= total) return;
                setPlaying(false);
                setShown(shown + 1);
              }}
            >
              Next
            </Button>
            <Button
              variant="secondary"
              className={`${SMALL} ${INERT}`}
              aria-disabled={shown >= total}
              onClick={() => {
                if (shown >= total) return;
                setPlaying(false);
                setShown(total);
              }}
            >
              Show the end
            </Button>
            <span className="text-xs">{`Showing ${String(shown)} of ${String(total)}`}</span>
          </div>
          <ol className="m-0 grid gap-1 pl-5 text-sm">
            {trial.events.slice(0, shown).map((e, i) => (
              // Events only ever append, so the position is a stable key.
              <li
                key={i}
                aria-current={i === shown - 1 ? 'step' : undefined}
                className={i === shown - 1 ? 'font-medium' : undefined}
              >
                {describeEvent(e)}
              </li>
            ))}
          </ol>
        </section>
      )}
    </section>
  );
}
