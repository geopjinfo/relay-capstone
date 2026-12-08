import {
  ErrorBody,
  KbDocument,
  KbDocumentList,
  KbDocumentParams,
  KbDocumentUpload,
  KNOWLEDGE_BASE_LIMITS,
  KnowledgeBase,
  KnowledgeBaseCreate,
  KnowledgeBaseList,
  KnowledgeBaseParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { KnowledgeBaseController } from '../controllers/knowledge-base-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const ERRORS = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
} as const;

// The text plus JSON escaping (a quote or newline doubles, a control character is six bytes) and
// the other fields; the schema checks the text itself against 1 MiB.
const UPLOAD_BODY_LIMIT = KNOWLEDGE_BASE_LIMITS.documentBytes * 6 + 64 * 1024;

/**
 * A workspace's knowledge bases for the retrieve step (REQ-475, D-1664). Production only, behind
 * RELAY_KNOWLEDGE_BASE. Members read them; editors add and remove bases and documents, each an
 * audit event. An upload is chunked and embedded before anything is stored.
 */
export function knowledgeBaseRoutes(controller: KnowledgeBaseController): RouteRegistrar {
  return (app) => {
    app.get(
      '/knowledge-bases',
      {
        schema: {
          tags: ['knowledge'],
          description: "The workspace's knowledge bases by name; at most 50.",
          response: { 200: KnowledgeBaseList, ...ERRORS },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.post(
      '/knowledge-bases',
      {
        schema: {
          tags: ['knowledge'],
          description:
            "Makes an empty knowledge base embedded with the api's EMBEDDINGS_MODEL (201). A taken name is 409 knowledge_base_exists; a workspace keeps at most 50. Each is an audit event.",
          body: KnowledgeBaseCreate,
          response: { 201: KnowledgeBase, 409: ErrorBody, 415: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.create(req.body.name, auditSourceFor(req))),
    );
    app.get(
      '/knowledge-bases/:name',
      {
        schema: {
          tags: ['knowledge'],
          description: 'One knowledge base.',
          params: KnowledgeBaseParams,
          response: { 200: KnowledgeBase, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.name)),
    );
    app.delete(
      '/knowledge-bases/:name',
      {
        schema: {
          tags: ['knowledge'],
          description:
            'Removes a knowledge base with every document and chunk in it, and answers what it was. A published retrieve step naming it then fails. An audit event.',
          params: KnowledgeBaseParams,
          response: { 200: KnowledgeBase, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.remove(req.params.name, auditSourceFor(req))),
    );
    app.get(
      '/knowledge-bases/:name/documents',
      {
        schema: {
          tags: ['knowledge'],
          description:
            "A knowledge base's documents, newest first, without their text; at most 200.",
          params: KnowledgeBaseParams,
          response: { 200: KbDocumentList, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await controller.documents(req.params.name)),
    );
    app.post(
      '/knowledge-bases/:name/documents',
      {
        bodyLimit: UPLOAD_BODY_LIMIT,
        schema: {
          tags: ['knowledge'],
          description:
            "Adds a plain-text document (at most 1 MiB): it is split into chunks of about 800 tokens with overlap, each chunk embedded with the api's EMBEDDINGS_MODEL, and stored in one transaction (201). Nothing is stored when embedding fails (502 embedding_upstream_failed). A base made with another model is 409 embedding_model_mismatch. An audit event.",
          params: KnowledgeBaseParams,
          body: KbDocumentUpload,
          response: {
            201: KbDocument,
            404: ErrorBody,
            409: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            502: ErrorBody,
            ...ERRORS,
          },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.upload(req.params.name, req.body, auditSourceFor(req))),
    );
    app.delete(
      '/knowledge-bases/:name/documents/:id',
      {
        schema: {
          tags: ['knowledge'],
          description:
            "Removes a document and its chunks, and answers the base's documents left. An audit event.",
          params: KbDocumentParams,
          response: { 200: KbDocumentList, 404: ErrorBody, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.removeDocument(req.params.name, req.params.id, auditSourceFor(req)),
        ),
    );
  };
}
