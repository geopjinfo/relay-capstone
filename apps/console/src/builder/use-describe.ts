import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import type { Workflow, WorkflowDefinition } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  commitBuilderDraft,
  describeIntoDraft,
  discardBuilderDraft,
  getBuilderDraft,
  saveBuilderDraft,
} from '../api/endpoints.js';
import { queryKeys } from '../hooks/query-keys.js';
import { parseDefinitionJson } from './definition-json.js';

// The builder's side of "describe it" (REQ-562): the server compiles into the builder draft
// (REQ-314), and Keep or Discard settles that draft.

/** A description the server compiled into the builder draft, waiting for Keep or Discard. */
export interface Described {
  /** What the editor showed before, put back by Discard. */
  readonly previous: WorkflowDefinition;
  readonly drafted: WorkflowDefinition;
  /** The builder draft's revision, sent as If-Match by Keep and Discard. */
  readonly revision: number;
  readonly explanation: string;
  readonly warnings: readonly string[];
  readonly recorded: string | null;
  readonly commitUnpublishes: boolean;
  /** Step ids the description added, so the canvas fades in only those. */
  readonly added: ReadonlySet<string>;
}

export type DescribeOutcome =
  | { readonly kind: 'drafted'; readonly described: Described }
  | { readonly kind: 'refused'; readonly reason: string; readonly missing: readonly string[] }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'unreadable'; readonly message: string };

/** Compiles a description into the draft at its current revision, read just before. */
export function useDescribeDraft(
  workflowId: string,
): (text: string, current: WorkflowDefinition) => Promise<DescribeOutcome> {
  const { client } = useApi();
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
          };
        }
        if (res.draft === null) return { kind: 'unreadable', message: 'The api saved no draft.' };
        const parsed = parseDefinitionJson(JSON.stringify(res.draft.definition), current);
        if (!parsed.ok) return { kind: 'unreadable', message: parsed.message };
        const before = new Set(current.nodes.map((n) => n.id));
        return {
          kind: 'drafted',
          described: {
            previous: current,
            drafted: parsed.definition,
            revision: res.draft.revision,
            explanation: res.explanation,
            warnings: res.warnings,
            recorded: res.recorded ?? null,
            commitUnpublishes: res.commit_unpublishes,
            added: new Set(
              parsed.definition.nodes.map((n) => n.id).filter((id) => !before.has(id)),
            ),
          },
        };
      } catch (error) {
        return { kind: 'failed', error };
      }
    },
    [client, workflowId],
  );
}

export interface DescribeReviewState {
  readonly described: Described | null;
  readonly busy: 'keep' | 'discard' | null;
  readonly error: unknown;
  readonly start: (described: Described) => void;
  /** Saves what the editor shows into the draft if it changed, then commits it. */
  readonly keep: (shown: WorkflowDefinition) => Promise<Workflow | null>;
  /** Deletes the draft; the caller puts `previous` back. */
  readonly discard: () => Promise<WorkflowDefinition | null>;
}

/** Keep and Discard for a described draft, through the builder draft routes (REQ-314). */
export function useDescribeReview(workflowId: string): DescribeReviewState {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const [described, setDescribed] = useState<Described | null>(null);
  const [busy, setBusy] = useState<'keep' | 'discard' | null>(null);
  const [error, setError] = useState<unknown>(null);
  return {
    described,
    busy,
    error,
    start: (d) => {
      setDescribed(d);
      setError(null);
    },
    keep: async (shown) => {
      if (described === null || busy !== null) return null;
      setBusy('keep');
      setError(null);
      try {
        let revision = described.revision;
        if (shown !== described.drafted) {
          const saved = await saveBuilderDraft(
            client,
            workflowId,
            shown,
            // The canvas lays out cards with no stored position, as it did for the draft.
            { schema: 1, nodes: {}, notes: [], groups: [] },
            revision,
          );
          revision = saved.draft?.revision ?? revision;
        }
        const view = await commitBuilderDraft(client, workflowId, revision);
        queryClient.setQueryData(queryKeys.workflow(workflowId), view.workflow);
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
      try {
        await discardBuilderDraft(client, workflowId, described.revision);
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
