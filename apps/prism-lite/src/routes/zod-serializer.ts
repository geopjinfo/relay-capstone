import type { FastifySerializerCompiler } from 'fastify/types/schema.js';
import { z } from 'zod';

/** A body that does not match its declared schema. Carries issue paths and codes, never values. */
export class ResponseShapeError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`response body does not match its schema: ${issues.join(', ')}`);
    this.name = 'ResponseShapeError';
  }
}

/** Route options declaring 2xx bodies by status; error bodies keep the default serializer. */
export const replies = (schemas: Readonly<Partial<Record<200 | 201, z.ZodType>>>) => ({
  schema: { response: { ...schemas } },
});

/** Route options declaring the 200 body; only 2xx, so error bodies keep the default serializer. */
export const reply200 = (schema: z.ZodType) => replies({ 200: schema });

/**
 * Serializes a route's declared response with its Zod schema and sends the parsed value, so the
 * schema's own mode decides what is stripped or refused (D-2962).
 */
export const zodSerializerCompiler: FastifySerializerCompiler<unknown> = ({ schema }) => {
  if (!(schema instanceof z.ZodType)) throw new TypeError('response schema must be a Zod schema');
  return (data) => {
    const r = schema.safeParse(data);
    if (!r.success) {
      throw new ResponseShapeError(r.error.issues.map((i) => `${i.path.join('.')}:${i.code}`));
    }
    return JSON.stringify(r.data);
  };
};
