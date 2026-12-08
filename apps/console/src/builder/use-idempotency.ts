import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { WorkflowDefinition } from '@relay/contract';
import {
  isIdempotencySupport,
  stepIdempotency,
  type IdempotencySupport,
  type StepIdempotency,
} from '@relay/contract/idempotency';
import { useApi } from '../api/api-context.js';
import { useBootFlags } from '../hooks/use-profile.js';
import { firstServer } from './call-operation.js';
import { usePinnedServers } from './use-operations.js';

type Declared = ReadonlyMap<string, IdempotencySupport>;

/** Each side-effect step's badge by node id. */
export type StepBadges = ReadonlyMap<string, StepIdempotency>;

const NONE: Declared = new Map();

// Kept out of query-keys.ts on purpose: that file is in the first load, this one is builder only.
const DECLARATIONS_KEY = ['catalog', 'connections'] as const;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** One connection as the builder sees it: never its origins or credentials. */
export interface CatalogConnection {
  readonly name: string;
  readonly idempotency: IdempotencySupport;
  /** Null from an api that doesn't send it yet. */
  readonly type: string | null;
}

const NO_ROWS: readonly CatalogConnection[] = [];

/** The parts of `GET /catalog/connections` this reads; anything else in a row is ignored. */
function parseCatalog(body: unknown): readonly CatalogConnection[] {
  const rows: unknown = isRecord(body) ? body['connections'] : null;
  if (!Array.isArray(rows)) return NO_ROWS;
  const out: CatalogConnection[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const name = row['name'];
    const idempotency = row['idempotency'];
    const type = row['type'];
    if (typeof name === 'string' && isIdempotencySupport(idempotency))
      out.push({ name, idempotency, type: typeof type === 'string' ? type : null });
  }
  return out;
}

/**
 * The workspace's connections by name, type and declared support (REQ-480, REQ-494), read only
 * where connections are on. Any failure reads as "no connections", which can only lower a badge,
 * never raise one. `on` says whether connections are on at all.
 */
export function useConnectionCatalog(): {
  readonly on: boolean;
  readonly loaded: boolean;
  readonly connections: readonly CatalogConnection[];
} {
  const { client } = useApi();
  // Only production with RELAY_CONNECTIONS serves the route; asking elsewhere is a needless 404.
  const boot = useBootFlags();
  const on =
    boot?.profile === 'production' &&
    boot.flags.some(({ name, value }) => name === 'RELAY_CONNECTIONS' && value);
  const query = useQuery({
    queryKey: DECLARATIONS_KEY,
    enabled: on,
    queryFn: async ({ signal }): Promise<readonly CatalogConnection[] | null> => {
      try {
        const res = await client.request<unknown>('/catalog/connections', { signal });
        return parseCatalog(res.body);
      } catch {
        // 404 without RELAY_CONNECTIONS, or the api is down: nothing is declared.
        return null;
      }
    },
    // A lowered declaration must reach an open builder, so it rereads when the tab comes back.
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  return { on, loaded: query.data != null, connections: query.data ?? NO_ROWS };
}

/** Each connection's declared support (REQ-480); a connection missing from it is undeclared. */
export function useConnectionDeclarations(): Declared {
  const { connections } = useConnectionCatalog();
  return useMemo(
    () =>
      connections.length === 0
        ? NONE
        : new Map(connections.map((c) => [c.name, c.idempotency] as const)),
    [connections],
  );
}

/** Each node's badge by id; side-effect steps only. */
export function useStepIdempotency(definition: WorkflowDefinition): StepBadges {
  const declared = useConnectionDeclarations();
  const servers = usePinnedServers(definition.nodes);
  const badges = useMemo(() => {
    const out = new Map<string, StepIdempotency>();
    for (const node of definition.nodes) {
      // An imported operation's vendor preset comes from the server the worker will call (D-1519).
      const pinned = servers.get(node.id);
      const step = pinned === undefined ? node : { ...node, server: firstServer(pinned) };
      const badge = stepIdempotency(step, declared);
      if (badge !== null) out.set(node.id, badge);
    }
    return out;
  }, [definition, declared, servers]);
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
