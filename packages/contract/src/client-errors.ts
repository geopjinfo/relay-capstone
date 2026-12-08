import * as z from 'zod/mini';

/** Where in the console an error was caught (REQ-474 part three). */
export const CLIENT_ERROR_SOURCES = ['page', 'section', 'rejection'] as const;

/**
 * `POST /ops/client-errors`: one console error, sent to the api, which forwards it to Sentry
 * when SENTRY_DSN is set. Type and stack only: the console never sends the error's message.
 */
export const ClientErrorReport = z.strictObject({
  source: z.enum(CLIENT_ERROR_SOURCES),
  name: z
    .string()
    .check(z.regex(/^[A-Za-z_$][\w$.]{0,99}$/), z.describe("The error's type, such as TypeError")),
  frames: z
    .array(z.string().check(z.maxLength(500)))
    .check(
      z.maxLength(50),
      z.describe('Stack lines in the "    at fn (url:line:col)" form, innermost first'),
    ),
});
export type ClientErrorReport = z.infer<typeof ClientErrorReport>;
