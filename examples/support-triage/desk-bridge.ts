import { open } from 'node:fs/promises';
import * as z from '@relay/contract/browser-zod';
import { flagOn, FlagsResponse } from '@relay/contract';

const PREFIX = '/showcases/support-data';
const TicketId = z.string().check(z.regex(/^tkt_[1-9]\d*$/));
const TicketRow = z.object({ ticket_id: TicketId, status: z.string() });
const TicketPage = z.object({ tickets: z.array(TicketRow), next_after: z.nullable(TicketId) });
// Only the fields the desk shows: anything else TrustDesk adds to the context stays here.
const Order = z.object({ order_id: z.string(), status: z.string() });
const TicketContext = z.object({
  ticket: z.extend(TicketRow, { subject: z.string(), body: z.string() }),
  customer: z.object({ name: z.string(), email: z.string(), phone: z.optional(z.string()) }),
  order: z.nullable(Order),
  recent_orders: z.array(Order),
  history: z.array(z.extend(TicketRow, { subject: z.string() })),
});
const Report = z.record(z.string(), z.unknown());
const REPORT_LIMIT = 1_048_576;

interface Options {
  relayUrl: URL;
  trustdeskUrl: URL;
  credential?: string;
  upstream: typeof fetch;
  readReport: () => Promise<string | null>;
  onUnavailable?: () => void;
}

const error = (status: number, code: string, message: string) => ({
  status,
  body: { error: { code, message } },
});
const missing = () => error(404, 'not_found', 'Support desk resource not found.');

function resolveRead(
  path: string,
): { kind: 'tickets' | 'context' | 'eval'; upstream: string } | undefined {
  if (path === `${PREFIX}/eval`) return { kind: 'eval', upstream: '' };
  if (path === `${PREFIX}/tickets`) return { kind: 'tickets', upstream: '/tickets' };
  const base = `${PREFIX}/tickets`;
  if (path.startsWith(`${base}?after=`)) {
    const id = TicketId.safeParse(path.slice(`${base}?after=`.length));
    if (id.success) return { kind: 'tickets', upstream: `/tickets?after=${id.data}` };
  }
  if (path.startsWith(`${base}/`) && path.endsWith('/context')) {
    const id = TicketId.safeParse(path.slice(base.length + 1, -'/context'.length));
    if (id.success) return { kind: 'context', upstream: `/tickets/${id.data}/context` };
  }
  return undefined;
}

export function createDeskReadHandler(options: Options) {
  const unavailable = () => {
    options.onUnavailable?.();
    return error(503, 'desk_unavailable', 'Could not read the support desk resource.');
  };

  return async (
    method: string | undefined,
    path: string | undefined,
    caller: { authorization?: string; cookie?: string },
  ): Promise<{ status: number; body: unknown }> => {
    const read = method === 'GET' && path !== undefined ? resolveRead(path) : undefined;
    if (read === undefined) return missing();

    const auth: Record<string, string> = {};
    if (caller.authorization !== undefined) auth['authorization'] = caller.authorization;
    if (caller.cookie !== undefined) auth['cookie'] = caller.cookie;

    const signal = AbortSignal.timeout(8000);
    const fetchFrom = (origin: URL, resource: string, headers: Record<string, string>) =>
      options.upstream(new URL(resource, origin), { headers, redirect: 'error', signal });

    try {
      const settings = await fetchFrom(options.relayUrl, '/ops/flags', auth);
      if (settings.status === 401)
        return error(401, 'unauthorized', 'Relay credentials are required.');
      if (settings.status === 403) return error(403, 'forbidden', 'Relay access is required.');
      if (!settings.ok) return unavailable();
      const boot = FlagsResponse.parse(await settings.json());
      if (boot.profile !== 'production' || !flagOn(boot.flags, 'RELAY_SUPPORT_DESK'))
        return missing();

      // Require access to this workspace's showcase workflow, using the caller's identity.
      const workflow = await fetchFrom(options.relayUrl, '/workflows/wf_trustdesk_triage', auth);
      await workflow.body?.cancel();
      if (workflow.status === 404) return missing();
      if (workflow.status === 401 || workflow.status === 403)
        return error(403, 'forbidden', 'TrustDesk workflow access is required.');
      if (!workflow.ok) return unavailable();

      if (read.kind === 'eval') {
        const text = await options.readReport();
        const report = text === null ? null : Report.parse(JSON.parse(text));
        return { status: 200, body: { report } };
      }

      // TrustDesk checks bearer credentials with Relay. A signed-in console uses the bridge's
      // read credential after Relay has authorized the caller above. Session cookies stay in Relay.
      const authorization = caller.authorization ?? options.credential;
      if (authorization === undefined) return unavailable();
      const response = await fetchFrom(options.trustdeskUrl, read.upstream, { authorization });
      if (!response.ok) {
        await response.body?.cancel();
        return response.status === 404 ? missing() : unavailable();
      }
      const body: unknown = await response.json();
      return {
        status: 200,
        body: read.kind === 'tickets' ? TicketPage.parse(body) : TicketContext.parse(body),
      };
    } catch {
      return unavailable();
    }
  };
}

export async function readLatestReport(path: string | undefined): Promise<string | null> {
  if (path === undefined) return null;
  const file = await open(path, 'r').catch((err: unknown) => {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT')
      return null;
    throw err;
  });
  if (file === null) return null;
  try {
    const { size } = await file.stat();
    if (size > REPORT_LIMIT) throw new Error('TrustDesk report exceeds the size limit');
    const buffer = Buffer.alloc(size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== size) throw new Error('TrustDesk report changed during the read');
    return buffer.toString('utf8', 0, length);
  } finally {
    await file.close();
  }
}
