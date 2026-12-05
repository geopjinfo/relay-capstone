import { createContext, type JSX } from 'react';
import {
  idempotencyLabel,
  type IdempotencySupport,
  type StepIdempotency,
} from '@relay/contract/idempotency';
import type { StepBadges } from './use-idempotency.js';

export type { StepBadges };

export { idempotencyLabel };

/** A card's badge by node id. Null where nothing provides one, such as a run's graph. */
export const IdempotencyContext = createContext<StepBadges | null>(null);

const TONE: Readonly<Record<IdempotencySupport, string>> = {
  honoured: 'border-success-solid text-success-text',
  not_honoured: 'border-warning-solid text-warning-text',
  unknown: 'border-border text-fg-muted',
};

export function IdempotencyBadge(props: { badge: StepIdempotency }): JSX.Element {
  return (
    <span
      className={`justify-self-start rounded-full border px-1.5 text-xs ${TONE[props.badge.support]}`}
      data-idempotency={props.badge.support}
    >
      {idempotencyLabel(props.badge.support)}
    </span>
  );
}

function why(badge: StepIdempotency): string {
  switch (badge.source) {
    case 'node_type':
      return `${badge.by ?? 'This step'} calls a Relay target that replays a repeated key instead of acting twice.`;
    case 'vendor':
      return `${badge.by ?? 'The vendor'} ${badge.support === 'honoured' ? 'dedupes requests on the Idempotency-Key header' : 'ignores the Idempotency-Key header'}.`;
    case 'connection':
      return badge.support === 'unknown'
        ? `Nobody has said whether the target behind the connection ${badge.by ?? ''} dedupes on the Idempotency-Key header.`
        : `An admin declared that the target behind the connection ${badge.by ?? ''} ${badge.support === 'honoured' ? 'dedupes' : 'does not dedupe'} on the Idempotency-Key header.`;
    case 'default':
      return "Relay can't tell before the run where this request goes, so it can't say whether the target dedupes.";
  }
}

function meaning(support: IdempotencySupport): string {
  return support === 'honoured'
    ? 'If this step is retried or resumed after a crash, Relay resends the same key and the target acts once, as long as it still remembers the key (vendors keep keys for about a day).'
    : 'If this step is retried or resumed after a crash, Relay resends the same key, but the target may act again.';
}

/** The step inspector's note: the badge, where it comes from and what a retry does. */
export function IdempotencyNote(props: { badge: StepIdempotency }): JSX.Element {
  return (
    <section aria-label="Repeat safety" className="grid gap-1 text-sm">
      <IdempotencyBadge badge={props.badge} />
      <p className="m-0">{why(props.badge)}</p>
      <p className="m-0 text-fg-muted">{meaning(props.badge.support)}</p>
    </section>
  );
}

/** The publish dialog's list of side-effect steps, those that may repeat first. */
export function IdempotencySummary(props: {
  badges: ReadonlyMap<string, StepIdempotency>;
  nameOf: (id: string) => string;
}): JSX.Element | null {
  if (props.badges.size === 0) return null;
  const order: readonly IdempotencySupport[] = ['not_honoured', 'unknown', 'honoured'];
  const rows = [...props.badges].sort(
    ([a, x], [b, y]) => order.indexOf(x.support) - order.indexOf(y.support) || a.localeCompare(b),
  );
  return (
    <section aria-label="Steps that change things outside Relay" className="grid gap-1 text-sm">
      <h3 className="m-0 text-sm">{`Steps that change things outside Relay (${String(rows.length)})`}</h3>
      <ul className="m-0 pl-5">
        {rows.map(([id, badge]) => (
          <li key={id}>{`${props.nameOf(id)}: ${idempotencyLabel(badge.support)}`}</li>
        ))}
      </ul>
    </section>
  );
}
