import type {
  KbDocument,
  KbDocumentList,
  KbDocumentUpload,
  KnowledgeBase,
  KnowledgeBaseList,
} from '@relay/contract';
import type { ApiClient } from './api-fetch.js';

const seg = (name: string): string => encodeURIComponent(name);

// The api gives an upload 120 s to embed every chunk before it writes; this leaves room for that.
export const KB_UPLOAD_TIMEOUT_MS = 135_000;

/** Knowledge bases (REQ-475), production with `RELAY_KNOWLEDGE_BASE` on. */
export async function listKnowledgeBases(
  client: ApiClient,
  signal: AbortSignal,
): Promise<KnowledgeBaseList> {
  return (await client.request<KnowledgeBaseList>('/knowledge-bases', { signal })).body;
}

export async function getKnowledgeBase(
  client: ApiClient,
  name: string,
  signal: AbortSignal,
): Promise<KnowledgeBase> {
  return (await client.request<KnowledgeBase>(`/knowledge-bases/${seg(name)}`, { signal })).body;
}

export async function createKnowledgeBase(client: ApiClient, name: string): Promise<KnowledgeBase> {
  return (
    await client.request<KnowledgeBase>('/knowledge-bases', { method: 'POST', body: { name } })
  ).body;
}

export async function deleteKnowledgeBase(client: ApiClient, name: string): Promise<KnowledgeBase> {
  return (
    await client.request<KnowledgeBase>(`/knowledge-bases/${seg(name)}`, { method: 'DELETE' })
  ).body;
}

/** A base's documents, newest first, without their text. */
export async function listKbDocuments(
  client: ApiClient,
  name: string,
  signal: AbortSignal,
): Promise<KbDocumentList> {
  return (
    await client.request<KbDocumentList>(`/knowledge-bases/${seg(name)}/documents`, { signal })
  ).body;
}

/** Chunks and embeds the text on the api before anything is stored, so it can take a while. */
export async function uploadKbDocument(
  client: ApiClient,
  name: string,
  body: KbDocumentUpload,
): Promise<KbDocument> {
  return (
    await client.request<KbDocument>(`/knowledge-bases/${seg(name)}/documents`, {
      method: 'POST',
      body,
      timeoutMs: KB_UPLOAD_TIMEOUT_MS,
    })
  ).body;
}

/** Answers the documents left in the base. */
export async function deleteKbDocument(
  client: ApiClient,
  name: string,
  id: string,
): Promise<KbDocumentList> {
  return (
    await client.request<KbDocumentList>(`/knowledge-bases/${seg(name)}/documents/${seg(id)}`, {
      method: 'DELETE',
    })
  ).body;
}
