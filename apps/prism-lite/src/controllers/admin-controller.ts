import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { PrismError } from '../domain/errors.js';
import {
  decodeCursor,
  RUN_ID,
  type RequestLogService,
  type RequestSearch,
} from '../services/request-log-service.js';

export interface AdminInput {
  readonly query: unknown;
  readonly header: (name: string) => string | undefined;
}

export interface AdminReply {
  readonly status: number;
  readonly body: unknown;
}

export interface AdminController {
  requests(input: AdminInput): Promise<AdminReply>;
  usage(input: AdminInput): Promise<AdminReply>;
}

const DEFAULT_LIMIT = 50;
const Name = z.string().min(1).max(100);
const Instant = z.iso.datetime({ offset: true });
const intIn = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d{1,10}$/)
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));

// A repeated parameter arrives as an array, which every field refuses.
const Query = z
  .strictObject({
    workspace_id: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/)
      .optional(),
    from: Instant.optional(),
    to: Instant.optional(),
    route: Name.optional(),
    connection: Name.optional(),
    model: Name.optional(),
    status: intIn(100, 599).optional(),
    fallback: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    trace_id: z.string().min(1).max(64).optional(),
    run_id: z.string().regex(RUN_ID).optional(),
    step_seq: intIn(1, 2_147_483_647).optional(),
    limit: intIn(1, 200).optional(),
    cursor: z.string().min(1).max(400).optional(),
  })
  .refine((q) => q.step_seq === undefined || q.run_id !== undefined, {
    error: 'step_seq needs run_id',
    path: ['step_seq'],
  });

/** The widest usage window: a quarter, so one report never sums the whole retained log. */
const USAGE_MAX_DAYS = 92;
const DAY_MS = 86_400_000;

const UsageParams = z
  .strictObject({
    from: Instant,
    to: Instant,
    group_by: z.enum(['key', 'model', 'provider']),
  })
  .refine((q) => Date.parse(q.from) < Date.parse(q.to), {
    error: 'to must be after from',
    path: ['to'],
  })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= USAGE_MAX_DAYS * DAY_MS, {
    error: `the window is at most ${String(USAGE_MAX_DAYS)} days`,
    path: ['to'],
  });

const fail = (status: number, code: string, message: string): AdminReply => ({
  status,
  body: { error: { code, message } },
});

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

/**
 * The gateway's admin surface; reads, never content. In production only the Relay api calls it
 * (ADR-0006); elsewhere the ops console page (REQ-531, D-1186) calls it with the same token.
 */
export function createAdminController(token: string, log: RequestLogService): AdminController {
  const expected = digest(`Bearer ${token}`);
  // Equal-length digests, so the compare takes the same time whatever was sent.
  const authorized = (header: string | undefined): boolean =>
    header !== undefined && timingSafeEqual(digest(header), expected);

  return {
    async usage(input) {
      if (!authorized(input.header('authorization')))
        return fail(401, 'unauthorized', 'missing or invalid admin token');
      const parsed = UsageParams.safeParse(input.query ?? {});
      if (!parsed.success)
        return fail(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid query');
      const q = parsed.data;
      try {
        return {
          status: 200,
          body: await log.usage({ from: q.from, to: q.to, groupBy: q.group_by }),
        };
      } catch (err) {
        if (err instanceof PrismError && err.code === 'invalid_request')
          return fail(400, 'invalid_request', err.message);
        throw err;
      }
    },

    async requests(input) {
      if (!authorized(input.header('authorization')))
        return fail(401, 'unauthorized', 'missing or invalid admin token');
      const parsed = Query.safeParse(input.query ?? {});
      if (!parsed.success)
        return fail(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid query');
      const q = parsed.data;
      const cursor = q.cursor === undefined ? undefined : decodeCursor(q.cursor);
      if (q.cursor !== undefined && cursor === undefined)
        return fail(400, 'invalid_request', 'cursor was not issued by this gateway');
      const search: RequestSearch = {
        ...(q.workspace_id === undefined ? {} : { workspaceId: q.workspace_id }),
        ...(q.from === undefined ? {} : { from: q.from }),
        ...(q.to === undefined ? {} : { to: q.to }),
        ...(q.route === undefined ? {} : { route: q.route }),
        ...(q.connection === undefined ? {} : { connection: q.connection }),
        ...(q.model === undefined ? {} : { model: q.model }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.fallback === undefined ? {} : { fallback: q.fallback }),
        ...(q.trace_id === undefined ? {} : { traceId: q.trace_id }),
        ...(q.run_id === undefined ? {} : { runId: q.run_id }),
        ...(q.step_seq === undefined ? {} : { stepSeq: q.step_seq }),
        ...(cursor === undefined ? {} : { cursor }),
        limit: q.limit ?? DEFAULT_LIMIT,
      };
      try {
        return { status: 200, body: await log.search(search) };
      } catch (err) {
        if (err instanceof PrismError && err.code === 'invalid_request')
          return fail(400, 'invalid_request', err.message);
        throw err;
      }
    },
  };
}
