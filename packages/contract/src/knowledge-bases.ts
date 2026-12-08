import { z } from 'zod';
import { Timestamp } from './common.js';

/** Knowledge bases (REQ-475): limits the api, the tables and the console share. */
export const KNOWLEDGE_BASE_LIMITS = Object.freeze({
  basesPerWorkspace: 50,
  documentBytes: 1024 * 1024,
  titleChars: 300,
  sourceChars: 2000,
  listed: 200,
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
// Postgres refuses NUL in text and turns a lone surrogate into U+FFFD.
const storable = (s: string): boolean => !s.includes('\u0000') && !LONE_SURROGATE.test(s);
const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

export const KnowledgeBaseName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/)
  .describe('1 to 64 lowercase letters, digits, _, . and -, starting with a letter or digit');

export const KnowledgeBaseParams = z.strictObject({ name: KnowledgeBaseName });

export const KbDocumentParams = z.strictObject({
  name: KnowledgeBaseName,
  id: z
    .string()
    .regex(/^[1-9]\d{0,18}$/)
    .describe('The document id'),
});

/** `POST /knowledge-bases`: a new, empty base embedded with the api's configured model. */
export const KnowledgeBaseCreate = z.strictObject({ name: KnowledgeBaseName });

export const KnowledgeBase = z.strictObject({
  name: KnowledgeBaseName,
  embedding_model: z.string().describe('Every chunk and query of this base is embedded with it'),
  created_by: z.string().nullable(),
  created_at: Timestamp,
});

export const KnowledgeBaseList = z.strictObject({ knowledge_bases: z.array(KnowledgeBase) });

/** `POST /knowledge-bases/{name}/documents`: plain text, chunked and embedded on upload. */
export const KbDocumentUpload = z.strictObject({
  title: z.string().trim().min(1).max(KNOWLEDGE_BASE_LIMITS.titleChars).refine(storable),
  source: z
    .string()
    .min(1)
    .max(KNOWLEDGE_BASE_LIMITS.sourceChars)
    .refine(storable)
    .nullable()
    .default(null)
    .describe('Where the text came from (a file name or URL), shown beside a retrieved passage'),
  text: z
    .string()
    .refine((s) => s.trim() !== '', 'is blank')
    .refine(storable, 'holds NUL or an unpaired surrogate')
    .refine(
      (s) => utf8Bytes(s) <= KNOWLEDGE_BASE_LIMITS.documentBytes,
      `is over ${String(KNOWLEDGE_BASE_LIMITS.documentBytes)} bytes`,
    )
    .describe('Plain text, at most 1 MiB of UTF-8'),
});

export const KbDocument = z.strictObject({
  id: z.string(),
  title: z.string(),
  source: z.string().nullable(),
  bytes: z.number().int(),
  chunk_count: z.number().int(),
  created_by: z.string().nullable(),
  created_at: Timestamp,
});

export const KbDocumentList = z.strictObject({ documents: z.array(KbDocument) });

export type KnowledgeBaseCreate = z.infer<typeof KnowledgeBaseCreate>;
export type KnowledgeBase = z.infer<typeof KnowledgeBase>;
export type KnowledgeBaseList = z.infer<typeof KnowledgeBaseList>;
export type KbDocumentUpload = z.infer<typeof KbDocumentUpload>;
export type KbDocument = z.infer<typeof KbDocument>;
export type KbDocumentList = z.infer<typeof KbDocumentList>;
