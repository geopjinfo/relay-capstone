import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type {
  KbDocumentList,
  KbDocumentUpload,
  KnowledgeBase,
  KnowledgeBaseList,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  createKnowledgeBase,
  deleteKbDocument,
  deleteKnowledgeBase,
  getKnowledgeBase,
  listKbDocuments,
  listKnowledgeBases,
  uploadKbDocument,
} from '../api/knowledge-bases.js';
import { queryKeys } from './query-keys.js';

export function useKnowledgeBases(): UseQueryResult<KnowledgeBaseList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.knowledgeBases(),
    queryFn: ({ signal }) => listKnowledgeBases(client, signal),
  });
}

export function useKnowledgeBase(name: string, enabled: boolean): UseQueryResult<KnowledgeBase> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.knowledgeBase(name),
    queryFn: ({ signal }) => getKnowledgeBase(client, name, signal),
    enabled,
  });
}

export function useKbDocuments(name: string, enabled: boolean): UseQueryResult<KbDocumentList> {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.kbDocuments(name),
    queryFn: ({ signal }) => listKbDocuments(client, name, signal),
    enabled,
  });
}

function useListReread(): () => Promise<void> {
  const cache = useQueryClient();
  return async () => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.knowledgeBases(), exact: true }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  };
}

/** A new, empty base (REQ-475); an audit event, so audit rereads with the list. */
export function useCreateKnowledgeBase() {
  const { client } = useApi();
  const reread = useListReread();
  return useMutation({
    mutationFn: (name: string) => createKnowledgeBase(client, name),
    onSuccess: reread,
  });
}

/**
 * Every write one base takes (REQ-475). Each is an audit event, so audit rereads as well; a
 * removed document answers the list left, which goes straight into the cache.
 */
export function useKnowledgeBaseWrites(name: string) {
  const { client } = useApi();
  const cache = useQueryClient();
  const reread = useListReread();
  const remove = useMutation({
    mutationFn: () => deleteKnowledgeBase(client, name),
    onSuccess: reread,
  });
  const upload = useMutation({
    mutationFn: (body: KbDocumentUpload) => uploadKbDocument(client, name, body),
    // Settled, not succeeded: an upload the console stopped waiting for may still have landed.
    onSettled: async () => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: queryKeys.kbDocuments(name) }),
        cache.invalidateQueries({ queryKey: queryKeys.audit() }),
      ]);
    },
  });
  const removeDocument = useMutation({
    mutationFn: (id: string) => deleteKbDocument(client, name, id),
    onSuccess: async (left) => {
      cache.setQueryData(queryKeys.kbDocuments(name), left);
      await cache.invalidateQueries({ queryKey: queryKeys.audit() });
    },
  });
  /** Drops what was cached for a removed base, so one remade under its name starts clean. */
  const forget = (): void => {
    cache.removeQueries({ queryKey: queryKeys.knowledgeBase(name) });
  };
  return { remove, upload, removeDocument, forget };
}
