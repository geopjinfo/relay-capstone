import { z } from 'zod';

export const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** Every refusal a protected route can answer with. */
export const errors = { 400: ErrorBody, 401: ErrorBody, 404: ErrorBody, 503: ErrorBody };

/** The refusals of a route that writes under an Idempotency-Key. */
export const writeErrors = { ...errors, 409: ErrorBody };
