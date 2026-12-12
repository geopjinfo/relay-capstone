import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import type {
  BuilderDraftResponse,
  Workflow,
  WorkflowDefinition,
  WorkflowUi,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import {
  commitBuilderDraft,
  describeIntoDraft,
  discardBuilderDraft,
  getBuilderDraft,
  saveBuilderDraft,
} from '../api/endpoints.js';
import { staysInWorkspace } from '../app/query-client.js';
import { queryKeys } from '../hooks/query-keys.js';
import { parseDefinitionJson } from './definition-json.js';

// The builder's side of "describe it" (REQ-562): the server compiles into the builder draft
// (REQ-314), and Keep or Discard settles that draft.

/** A description the server compiled into the builder draft, waiting for Keep or Discard. */
export interface Described {
  /** What the editor showed when the draft arrived, put back by Discard. */
  readonly previous: WorkflowDefinition;
  /** The draft as the server holds it; Keep saves the editor's copy first if it differs. */
  readonly drafted: WorkflowDefinition;
  /** The draft's layout, sent back with an edited copy so commit keeps labels and notes. */
  readonly ui: WorkflowUi;
  /** The builder draft's revision, sent as If-Match by Keep and Discard. */
  readonly revision: number;
  readonly explanation: string;
  readonly warnings: readonly string[];
  /** Choices the description left open (REQ-328); empty unless the server asks for them. */
  readonly questions: readonly string[];
  readonly recorded: string | null;
  readonly commitUnpublishes: boolean;
  /** Step ids the description added, so the canvas fades in only those. */
  readonly added: ReadonlySet<string>;
}

/** What the server answered, before the editor says what it replaces. */
export type Drafted = Omit<Described, 'previous' | 'added'>;

export type DescribeOutcome =
  | { readonly kind: 'drafted'; readonly drafted: Drafted }
  | {
      readonly kind: 'refused';
      readonly reason: string;
      readonly missing: readonly string[];
      readonly recorded: string | null;
    }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'unreadable'; readonly message: string };

/** The step ids `next` has that `before` hadn't. */
export function addedSteps(before: WorkflowDefinition, next: WorkflowDefinition): Set<string> {
  const had = new Set(before.nodes.map((n) => n.id));
  return new Set(next.nodes.map((n) => n.id).filter((id) => !had.has(id)));
}

const REDACTED = '[Redacted]';

/**
 * The draft as the editor can show it. A `[Redacted]` webhook secret stays `[Redacted]` even when
 * the workflow has none yet: the server drew a fresh one, and saving the edited copy back with
 * the marker is what keeps it.
 */
function readDraft(
  draft: NonNullable<BuilderDraftResponse['draft']>,
  current: WorkflowDefinition,
): { ok: true; definition: WorkflowDefinition } | { ok: false; message: string } {
  const parsed = parseDefinitionJson(JSON.stringify(draft.definition), current);
  if (!parsed.ok) return parsed;
  const trigger = draft.definition['trigger'];
  const fresh =
    typeof trigger === 'object' &&
    trigger !== null &&
    'secret' in trigger &&
    trigger.secret === REDACTED &&
    parsed.definition.trigger.secret === undefined;
  return {
    ok: true,
    definition: fresh
      ? { ...parsed.definition, trigger: { ...parsed.definition.trigger, secret: REDACTED } }
      : parsed.definition,
  };
}

function draftedFrom(
  draft: NonNullable<BuilderDraftResponse['draft']>,
  current: WorkflowDefinition,
  said: {
    explanation: string;
    warnings: readonly string[];
    questions: readonly string[];
    recorded: string | null;
  },
  commitUnpublishes: boolean,
): DescribeOutcome {
  const read = readDraft(draft, current);
  if (!read.ok) return { kind: 'unreadable', message: read.message };
  return {
    kind: 'drafted',
    drafted: {
      drafted: read.definition,
      ui: draft.ui,
      revision: draft.revision,
      ...said,
      commitUnpublishes,
    },
  };
}

/** Compiles a description into the draft at its current revision, read just before. */
export function useDescribeDraft(
  workflowId: string,
): (text: string, current: WorkflowDefinition) => Promise<DescribeOutcome> {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useCallback(
    async (text, current) => {
      try {
        const open = await getBuilderDraft(client, workflowId);
        const res = await describeIntoDraft(client, workflowId, text, open.draft?.revision ?? 0);
        if ('refusal' in res) {
          return {
            kind: 'refused',
            reason: res.refusal.reason,
            missing: res.refusal.missing_capabilities,
            recorded: res.recorded ?? null,
          };
        }
        // A draft now waits on the server even if this page goes away; the next visit finds it.
        void queryClient.invalidateQueries({ queryKey: queryKeys.builderDraft(workflowId) });
        if (res.draft === null) return { kind: 'unreadable', message: 'The api saved no draft.' };
        return draftedFrom(
          res.draft,
          current,
          {
            explanation: res.explanation,
            warnings: res.warnings,
            questions: res.questions ?? [],
            recorded: res.recorded ?? null,
          },
          res.commit_unpublishes,
        );
      } catch (error) {
        // A timed-out answer can still mean a saved draft: read again so the panel offers it.
        void queryClient.invalidateQueries({ queryKey: queryKeys.builderDraft(workflowId) });
        return { kind: 'failed', error };
      }
    },
    [client, queryClient, workflowId],
  );
}

/** How often the panel reads the draft again after a describe that may still save one. */
export const LATE_SAVE_POLL_MS = 3_000;
/** How long it keeps reading: well past the api's model call (AI_TIMEOUT_MS, 30 s by default). */
export const LATE_SAVE_WINDOW_MS = 120_000;

/**
 * Whether a failed describe may still save a draft: a timeout, a network or server error can
 * end the request before the api's save lands, but a 4xx refusal (other than 408 or 429) saved
 * nothing.
 */
export function mightStillSave(error: unknown): boolean {
  const status = error instanceof ApiError ? error.status : null;
  return status === null || status >= 500 || status === 408 || status === 429;
}

/**
 * A builder draft already on the server when the builder opens: one a describe saved after the
 * page was left, or one it couldn't show. The panel offers it for review so it is never hidden.
 */
export function useWaitingDraft(
  workflowId: string,
  enabled: boolean,
  /** True after a describe failed in a way that may still save: read again until one shows. */
  watching = false,
): {
  readonly waiting: boolean;
  readonly review: (current: WorkflowDefinition) => DescribeOutcome;
  /** Deletes the waiting draft, for one the editor can't show. */
  readonly discard: () => Promise<{ readonly kind: 'failed'; readonly error: unknown } | null>;
} {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: queryKeys.builderDraft(workflowId),
    queryFn: ({ signal }) => getBuilderDraft(client, workflowId, signal),
    enabled,
    retry: false,
    refetchInterval: (q) => (watching && q.state.data?.draft == null ? LATE_SAVE_POLL_MS : false),
  });
  const open = query.data;
  return {
    waiting: enabled && open?.draft != null,
    review: (current) =>
      open?.draft == null
        ? { kind: 'unreadable', message: 'No draft is waiting.' }
        : draftedFrom(
            open.draft,
            current,
            {
              explanation: 'A draft saved earlier and not yet kept or discarded.',
              warnings: [],
              questions: [],
              recorded: null,
            },
            open.commit_unpublishes,
          ),
    discard: async () => {
      if (open?.draft == null) return null;
      const stays = staysInWorkspace(queryClient);
      try {
        await discardBuilderDraft(client, workflowId, open.draft.revision);
        if (!stays()) return null;
        queryClient.setQueryData(queryKeys.builderDraft(workflowId), {
          draft: null,
          commit_unpublishes: open.commit_unpublishes,
        });
        return null;
      } catch (error) {
        return { kind: 'failed', error };
      }
    },
  };
}

export interface DescribeReviewState {
  readonly described: Described | null;
  readonly busy: 'keep' | 'discard' | null;
  readonly error: unknown;
  /** The steps fading in now; empty once the fade has had its time, so it never replays. */
  readonly arriving: ReadonlySet<string>;
  readonly start: (described: Described) => void;
  /** Ends the fade at once, so an undo and redo don't play it again. */
  readonly stopArriving: () => void;
  /**
   * Saves what the editor shows into the draft if it changed, then commits it. `editorUi` is the
   * editor's layout for `shown`; it fills in steps the draft's layout lacks.
   */
  readonly keep: (shown: WorkflowDefinition, editorUi: WorkflowUi) => Promise<Workflow | null>;
  /** Deletes the draft; the caller puts `previous` back. */
  readonly discard: () => Promise<WorkflowDefinition | null>;
}

/**
 * The draft's layout, plus the editor's entries for steps it lacks: an edit can bring back a step
 * the draft dropped, and commit replaces the stored layout with the draft's.
 */
export function keptUi(draftUi: WorkflowUi, editorUi: WorkflowUi): WorkflowUi {
  const missing = Object.entries(editorUi.nodes).filter(
    ([id]) => !Object.hasOwn(draftUi.nodes, id),
  );
  return { ...draftUi, nodes: { ...Object.fromEntries(missing), ...draftUi.nodes } };
}

const NONE: ReadonlySet<string> = new Set();
/** Long enough for the eighth card's staggered fade (canvas.css) to finish. */
const ARRIVAL_MS = 2_000;

/** Keep and Discard for a described draft, through the builder draft routes (REQ-314). */
export function useDescribeReview(workflowId: string): DescribeReviewState {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const [described, setDescribed] = useState<Described | null>(null);
  const [busy, setBusy] = useState<'keep' | 'discard' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [arriving, setArriving] = useState<ReadonlySet<string>>(NONE);
  useEffect(() => {
    if (arriving.size === 0) return;
    const timer = setTimeout(() => {
      setArriving(NONE);
    }, ARRIVAL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [arriving]);
  return {
    described,
    busy,
    error,
    arriving,
    start: (d) => {
      setDescribed(d);
      setArriving(d.added);
      setError(null);
    },
    stopArriving: () => {
      setArriving(NONE);
    },
    keep: async (shown, editorUi) => {
      if (described === null || busy !== null) return null;
      setBusy('keep');
      setError(null);
      const stays = staysInWorkspace(queryClient);
      try {
        let revision = described.revision;
        if (shown !== described.drafted) {
          const ui = keptUi(described.ui, editorUi);
          const saved = await saveBuilderDraft(client, workflowId, shown, ui, revision);
          revision = saved.draft?.revision ?? revision;
          // The draft now holds the edit: a retry after a failed commit must send this revision.
          const at = revision;
          setDescribed((d) => (d === null ? d : { ...d, drafted: shown, revision: at }));
        }
        const view = await commitBuilderDraft(client, workflowId, revision);
        // The workspace moved meanwhile: the commit stands, but its answer isn't this cache's.
        if (!stays()) return null;
        queryClient.setQueryData(queryKeys.workflow(workflowId), view.workflow);
        queryClient.setQueryData(queryKeys.builderDraft(workflowId), {
          draft: null,
          commit_unpublishes: view.workflow.status === 'published',
        });
        setDescribed(null);
        return view.workflow;
      } catch (e) {
        setError(e);
        return null;
      } finally {
        setBusy(null);
      }
    },
    discard: async () => {
      if (described === null || busy !== null) return null;
      setBusy('discard');
      setError(null);
      const stays = staysInWorkspace(queryClient);
      try {
        await discardBuilderDraft(client, workflowId, described.revision);
        if (!stays()) return null;
        queryClient.setQueryData(queryKeys.builderDraft(workflowId), {
          draft: null,
          commit_unpublishes: described.commitUnpublishes,
        });
        setDescribed(null);
        return described.previous;
      } catch (e) {
        setError(e);
        return null;
      } finally {
        setBusy(null);
      }
    },
  };
}
