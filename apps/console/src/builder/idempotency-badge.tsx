import { createContext, useMemo, useState, type JSX } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { WorkflowDefinition } from '@relay/contract';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- Plain TypeScript with no schema library, loaded with the builder chunk only.
import {
  idempotencyLabel,
  isIdempotencySupport,
  stepIdempotency,
  type IdempotencySupport,
  type StepIdempotency,
} from '@relay/contract/idempotency';
import { useApi } from '../api/api-context.js';
import { useBootFlags } from '../hooks/use-profile.js';

type Declared = ReadonlyMap<string, IdempotencySupport>;

/** Each side-effect step's badge by node id. */
export type StepBadges = ReadonlyMap<string, StepIdempotency>;

export { idempotencyLabel };

const NONE: Declared = new Map();

// Kept out of query-keys.ts on purpose: that file is in the first load, this one is builder only.
const DECLARATIONS_KEY = ['catalog', 'connections'] as const;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The parts of `GET /catalog/connections` this reads; anything else in a row is ignored. */
function parseDeclarations(body: unknown): Declared {
  const rows: unknown = isRecord(body) ? body['connections'] : null;
  if (!Array.isArray(rows)) return NONE;
  const out = new Map<string, IdempotencySupport>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const name = row['name'];
    const idempotency = row['idempotency'];
    if (typeof name === 'string' && isIdempotencySupport(idempotency)) out.set(name, idempotency);
  }
  return out;
}

/**
 * Each connection's declared support (REQ-480), read only where connections are on. Any failure
 * reads as "nobody declared anything", which can only lower a badge, never raise one.
 */
export function useConnectionDeclarations(): Declared {
  const { client } = useApi();
  // Only production with RELAY_CONNECTIONS serves the route; asking elsewhere is a needless 404.
  const boot = useBootFlags();
  const on =
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_CONNECTIONS' && value);
  const query = useQuery({
    queryKey: DECLARATIONS_KEY,
    enabled: on,
    queryFn: async ({ signal }): Promise<Declared> => {
      try {
        const res = await client.request<unknown>('/catalog/connections', { signal });
        return parseDeclarations(res.body);
      } catch {
        // 404 without RELAY_CONNECTIONS, or the api is down: nothing is declared.
        return NONE;
      }
    },
    // A lowered declaration must reach an open builder, so it rereads when the tab comes back.
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  return query.data ?? NONE;
}

/** Each node's badge by id; side-effect steps only. */
export function useStepIdempotency(definition: WorkflowDefinition): StepBadges {
  const declared = useConnectionDeclarations();
  const badges = useMemo(() => {
    const out = new Map<string, StepIdempotency>();
    for (const node of definition.nodes) {
      const badge = stepIdempotency(node, declared);
      if (badge !== null) out.set(node.id, badge);
    }
    return out;
  }, [definition, declared]);
  // Same map while no badge changes, so typing in a step doesn't redraw the canvas (REQ-326).
  const key = [...badges]
    .map(([id, b]) => `${id}\u0000${b.support}\u0000${b.source}\u0000${b.by ?? ''}`)
    .join('\u0001');
  // React's documented way to keep derived state across renders.
  const [kept, setKept] = useState({ key, badges });
  if (kept.key !== key) {
    setKept({ key, badges });
    return badges;
  }
  return kept.badges;
}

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
