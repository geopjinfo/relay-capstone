import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { PrismError } from '../domain/errors.js';
import type { CaptureAdmin, CaptureSettingsView } from '../domain/ports.js';
import {
  decodeCursor,
  RUN_ID,
  type RequestLogService,
  type RequestSearch,
} from '../services/request-log-service.js';

export interface AdminInput {
  readonly query: unknown;
  readonly header: (name: string) => string | undefined;
  readonly body?: unknown;
  /** The `{id}` path segment, where the route has one. */
  readonly id?: string;
}

export interface AdminReply {
  readonly status: number;
  readonly body: unknown;
}

export interface AdminController {
  requests(input: AdminInput): Promise<AdminReply>;
  capture(input: AdminInput): Promise<AdminReply>;
  setCapture(input: AdminInput): Promise<AdminReply>;
  removeCapture(input: AdminInput): Promise<AdminReply>;
  content(input: AdminInput): Promise<AdminReply>;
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

const WorkspaceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);

// A repeated parameter arrives as an array, which every field refuses.
const Query = z
  .strictObject({
    workspace_id: WorkspaceId.optional(),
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

const CaptureChange = z
  .strictObject({
    enabled: z.boolean().optional(),
    retention_days: z.number().int().min(1).max(90).optional(),
  })
  .refine((c) => c.enabled !== undefined || c.retention_days !== undefined, {
    error: 'give enabled, retention_days or both',
  });

const RequestId = z.uuid();

// The `updated_at` the change answered, as the api got it: UTC with microseconds.
const RemoveCapture = z.strictObject({
  workspace_id: WorkspaceId,
  updated_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
});

// Capture is per workspace (REQ-424 part five). Without one the default workspace is meant, which
// is what an api from before part five asks about during a rolling deploy.
const CaptureScope = z
  .strictObject({ workspace_id: WorkspaceId.optional() })
  .transform((q) => q.workspace_id ?? 'ws_default');

const settingsBody = (v: CaptureSettingsView) => ({
  enabled: v.enabled,
  retention_days: v.retentionDays,
  updated_at: v.updatedAt,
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
 * The gateway's admin surface (ADR-0006). In production only the Relay api calls it, and the api
 * checks who may ask and audits each capture change and content read (REQ-424); here the token
 * is the whole check. Elsewhere the ops console page (REQ-531, D-1186) uses the same token for
 * reads only: it never calls the capture or content routes (D-1263).
 */
export function createAdminController(
  token: string,
  log: RequestLogService,
  capture: CaptureAdmin,
): AdminController {
  const expected = digest(`Bearer ${token}`);
  // Equal-length digests, so the compare takes the same time whatever was sent.
  const authorized = (header: string | undefined): boolean =>
    header !== undefined && timingSafeEqual(digest(header), expected);

  const refused = (input: AdminInput): AdminReply | undefined =>
    authorized(input.header('authorization'))
      ? undefined
      : fail(401, 'unauthorized', 'missing or invalid admin token');

  return {
    async capture(input) {
      const no = refused(input);
      if (no !== undefined) return no;
      const ws = CaptureScope.safeParse(input.query ?? {});
      if (!ws.success) return fail(400, 'invalid_request', 'invalid workspace_id');
      return { status: 200, body: settingsBody(await capture.view(ws.data)) };
    },
    async setCapture(input) {
      const no = refused(input);
      if (no !== undefined) return no;
      const ws = CaptureScope.safeParse(input.query ?? {});
      if (!ws.success) return fail(400, 'invalid_request', 'invalid workspace_id');
      const parsed = CaptureChange.safeParse(input.body ?? null);
      if (!parsed.success)
        return fail(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid body');
      const { before, after } = await capture.update(ws.data, {
        ...(parsed.data.enabled === undefined ? {} : { enabled: parsed.data.enabled }),
        ...(parsed.data.retention_days === undefined
          ? {}
          : { retentionDays: parsed.data.retention_days }),
      });
      return { status: 200, body: { before: settingsBody(before), after: settingsBody(after) } };
    },
    async removeCapture(input) {
      const no = refused(input);
      if (no !== undefined) return no;
      const q = RemoveCapture.safeParse(input.query ?? {});
      if (!q.success) return fail(400, 'invalid_request', 'give workspace_id and updated_at');
      const removed = await capture.remove(q.data.workspace_id, q.data.updated_at);
      return { status: 200, body: { removed } };
    },
    async content(input) {
      const no = refused(input);
      if (no !== undefined) return no;
      const ws = CaptureScope.safeParse(input.query ?? {});
      if (!ws.success) return fail(400, 'invalid_request', 'invalid workspace_id');
      const id = RequestId.safeParse(input.id);
      if (!id.success) return fail(400, 'invalid_request', 'request id must be a UUID');
      // Ids are minted lowercase; an uppercase copy of one is the same call.
      // Another workspace's body reads as missing, so its id says nothing either way.
      const body = await capture.content(ws.data, id.data.toLowerCase());
      if (body === undefined) return fail(404, 'not_found', 'no stored content for this request');
      return {
        status: 200,
        body: {
          request_id: body.requestId,
          created_at: body.createdAt,
          messages: body.messages,
          answer: body.answer,
        },
      };
    },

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
      const no = refused(input);
      if (no !== undefined) return no;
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
