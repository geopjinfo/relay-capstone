import type { Integration, IntegrationDiff, IntegrationDiffWorkflow } from '@relay/contract';
import { useId, type JSX } from 'react';
import { hrefFor } from '../app/router.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { useIntegration, useIntegrationDiff } from '../hooks/use-integrations.js';

type Change = IntegrationDiff['changed'][number];
type Operation = IntegrationDiff['added'][number];

const WHERE_LABELS = {
  endpoint: 'Endpoint',
  params: 'What a step sends',
  output: 'What a step reads back',
} as const satisfies Record<Change['changes'][number]['where'], string>;

function BreakingTag(props: { breaking: boolean }): JSX.Element {
  return props.breaking ? (
    <span className="rounded-control border border-danger-solid px-2 text-sm text-danger-text">
      Breaking
    </span>
  ) : (
    <span className="rounded-control border border-border px-2 text-sm text-fg-muted">
      Not breaking
    </span>
  );
}

function Endpoint(props: { op: Operation }): JSX.Element {
  return (
    <span className="font-mono wrap-anywhere">
      {props.op.method.toUpperCase()} {props.op.path}
    </span>
  );
}

/**
 * What changed between two stored versions of an imported integration (REQ-495): the published
 * workflows it touches first, then removed, changed and added operations. The versions live in
 * the address, so a comparison can be linked; left out, the api compares the latest two.
 */
export function IntegrationChangesPage(props: {
  integration: string;
  from: number | null;
  to: number | null;
  /** Puts the picked versions in the address. */
  onVersions: (from: number, to: number) => void;
}): JSX.Element {
  const detail = useIntegration(props.integration);
  const single = detail.data !== undefined && detail.data.current_version < 2;
  // Asked for once the detail shows two versions, so a single one sends no doomed diff.
  const diff = useIntegrationDiff(
    props.integration,
    props.from,
    props.to,
    detail.data !== undefined && !single,
  );
  return (
    <section aria-labelledby="changes-title" className="grid gap-4">
      <p className="m-0">
        <a href={hrefFor({ name: 'integrations' })}>Integrations</a>
      </p>
      <h1 id="changes-title" className="m-0 wrap-anywhere">
        What changed in {props.integration}
      </h1>
      {detail.isPending ? (
        <Loading />
      ) : detail.isError ? (
        <ErrorBanner error={detail.error} onRetry={() => void detail.refetch()} />
      ) : single ? (
        <p className="m-0">
          Only one version is imported. Import the spec again to see what changed.
        </p>
      ) : (
        <>
          <VersionPicker
            detail={detail.data}
            {...shown(detail.data, props.from, props.to)}
            onVersions={props.onVersions}
          />
          {diff.isPending ? (
            <Loading />
          ) : diff.isError ? (
            <ErrorBanner error={diff.error} onRetry={() => void diff.refetch()} />
          ) : (
            <DiffView diff={diff.data} />
          )}
        </>
      )}
    </section>
  );
}

/**
 * The versions the pickers show: the address's, else the api's defaults (the current version and
 * the one before it), so they read right while the diff loads or after it fails.
 */
function shown(
  detail: Integration,
  from: number | null,
  to: number | null,
): { from: number; to: number } {
  const newer = to ?? detail.current_version;
  return { from: from ?? Math.max(1, newer - 1), to: newer };
}

/** Two version lists; picking one moves to that comparison's address. */
function VersionPicker(props: {
  detail: Integration;
  from: number;
  to: number;
  onVersions: (from: number, to: number) => void;
}): JSX.Element {
  const id = useId();
  // The detail lists the latest 50; an older version named in the address is still offered.
  const versions = [
    ...new Set([...props.detail.versions.map((v) => v.version), props.from, props.to]),
  ].sort((a, b) => b - a);
  const options = versions.map((v) => (
    <option key={v} value={v}>
      Version {v}
      {v === props.detail.current_version ? ' (current)' : ''}
    </option>
  ));
  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1" htmlFor={`${id}-from`}>
        Compare
        <select
          id={`${id}-from`}
          value={props.from}
          onChange={(e) => {
            props.onVersions(Number(e.target.value), props.to);
          }}
        >
          {options}
        </select>
      </label>
      <label className="grid gap-1" htmlFor={`${id}-to`}>
        With
        <select
          id={`${id}-to`}
          value={props.to}
          onChange={(e) => {
            props.onVersions(props.from, Number(e.target.value));
          }}
        >
          {options}
        </select>
      </label>
    </div>
  );
}

function DiffView({ diff }: { diff: IntegrationDiff }): JSX.Element {
  const nothing = diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0;
  return (
    <div className="grid gap-4">
      <p className="m-0" role="status">
        {nothing
          ? `No operation changed between version ${String(diff.from_version)} and version ${String(diff.to_version)}.`
          : diff.breaking
            ? `Moving from version ${String(diff.from_version)} to version ${String(diff.to_version)} can break steps that use it.`
            : `Nothing that worked against version ${String(diff.from_version)} breaks in version ${String(diff.to_version)}.`}
      </p>
      <Workflows diff={diff} />
      {diff.removed.length > 0 ? (
        <OperationSection title="Removed operations">
          {diff.removed.map((op) => (
            <li key={op.id} className="flex flex-wrap items-baseline gap-2">
              <Endpoint op={op} /> <span>{op.name}</span> <BreakingTag breaking />
            </li>
          ))}
        </OperationSection>
      ) : null}
      {diff.changed.length > 0 ? (
        <OperationSection title="Changed operations">
          {diff.changed.map((op) => (
            <ChangedOperation key={op.id} op={op} />
          ))}
        </OperationSection>
      ) : null}
      {diff.added.length > 0 ? (
        <OperationSection title="Added operations">
          {diff.added.map((op) => (
            <li key={op.id} className="flex flex-wrap items-baseline gap-2">
              <Endpoint op={op} /> <span>{op.name}</span>
            </li>
          ))}
        </OperationSection>
      ) : null}
    </div>
  );
}

function OperationSection(props: { title: string; children: JSX.Element[] }): JSX.Element {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid gap-2">
      <h2 id={id} className="m-0 text-lg">
        {props.title}
      </h2>
      <ul className="m-0 grid list-none gap-2 p-0" role="list">
        {props.children}
      </ul>
    </section>
  );
}

function ChangedOperation({ op }: { op: Change }): JSX.Element {
  return (
    <li className="grid gap-1 rounded-control border border-border bg-surface p-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <Endpoint op={op} /> <span>{op.name}</span> <BreakingTag breaking={op.breaking} />
      </div>
      <ul className="m-0 grid gap-1 pl-5">
        {op.changes.map((c, i) => (
          <li key={i}>
            <span className="text-fg-muted">{WHERE_LABELS[c.where]}: </span>
            <span className="wrap-anywhere">{c.message}</span>
            {c.breaking ? <span className="text-danger-text"> (breaking)</span> : null}
          </li>
        ))}
      </ul>
      {op.truncated ? (
        <p className="m-0 text-sm text-fg-muted">More changes than these were found.</p>
      ) : null}
    </li>
  );
}

function Workflows({ diff }: { diff: IntegrationDiff }): JSX.Element {
  const id = useId();
  const from = String(diff.from_version);
  return (
    <section aria-labelledby={id} className="grid gap-2">
      <h2 id={id} className="m-0 text-lg">
        Published workflows on version {from}
      </h2>
      {diff.workflows.length === 0 ? (
        <p className="m-0 text-fg-muted">
          No published workflow has a step pinned to version {from} on an operation that changed.
        </p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0" role="list">
          {diff.workflows.map((wf) => (
            <AffectedWorkflow key={wf.id} wf={wf} />
          ))}
        </ul>
      )}
      {diff.workflows_truncated ? (
        <p className="m-0 text-sm text-fg-muted">
          More steps use these operations than the 1,000 listed.
        </p>
      ) : null}
    </section>
  );
}

function AffectedWorkflow({ wf }: { wf: IntegrationDiffWorkflow }): JSX.Element {
  return (
    <li className="grid gap-1 rounded-control border border-border bg-surface p-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <a className="wrap-anywhere" href={hrefFor({ name: 'workflow', workflowId: wf.id })}>
          {wf.name}
        </a>
        <span className="text-sm text-fg-muted">version {wf.version}</span>
        <BreakingTag breaking={wf.breaking} />
      </div>
      <ul className="m-0 grid gap-1 pl-5">
        {wf.steps.map((s, i) => (
          // Ids over 200 characters come back cut, so two can read the same.
          <li key={i}>
            Step <span className="font-mono wrap-anywhere">{s.node_id}</span> calls{' '}
            <span className="font-mono wrap-anywhere">{s.operation}</span>
            {s.breaking ? <span className="text-danger-text"> (breaking)</span> : null}
          </li>
        ))}
      </ul>
    </li>
  );
}
