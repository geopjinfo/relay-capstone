import { z } from 'zod';
import type { RelayProfile } from '@relay/contract';

// The worker's per-org operator settings (REQ-719): which org may reach which host:port past the
// multi-mode guard, and which orgs' model steps go to their own endpoint.

/** host:port with a DNS name, an IPv4 address or a bracketed IPv6 address, and a 1..65535 port. */
export function isHostPort(entry: string): boolean {
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):(\d{1,5})$/.exec(entry);
  const port = Number(m?.[2]);
  // The guard compares against the URL parser's spelling, so an entry it can't parse is refused
  // here, as a config error naming the variable, rather than thrown later as a TypeError.
  return m !== null && port >= 1 && port <= 65_535 && URL.canParse(`http://${entry}`);
}

export const ORG_ID = /^org_[a-z0-9_]{1,40}$/;

/** `org_<id>=host:port,host:port`: exact pairs, no wildcards or ranges (REQ-719). */
export const ORG_EGRESS = z.string().transform((value, ctx) => {
  const at = value.indexOf('=');
  const orgId = value.slice(0, Math.max(at, 0)).trim();
  const entries = value
    .slice(at + 1)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
  if (at === -1 || !ORG_ID.test(orgId) || entries.length === 0 || !entries.every(isHostPort)) {
    ctx.addIssue({
      code: 'custom',
      message:
        'must be an org id, =, then comma-separated host:port pairs, e.g. org_demo=world.internal:8080',
    });
    return z.NEVER;
  }
  return { orgId, entries };
});

/**
 * `org_<id>=<base url>,org_<id>=<base url>` (REQ-719 part three): an http(s) model base URL up to
 * `/v1`, with no credentials, query or fragment, and each org at most once.
 */
export const ORG_AI_ROUTES = z.string().transform((value, ctx) => {
  const routes: { orgId: string; baseUrl: string }[] = [];
  for (const part of value.split(',').map((s) => s.trim())) {
    if (part === '') continue;
    const at = part.indexOf('=');
    const orgId = part.slice(0, Math.max(at, 0)).trim();
    const raw = part.slice(at + 1).trim();
    // A `;`, `=` or space is a mistyped list, and a bare `?` or `#` (which URL drops from search
    // and hash) would end up in front of every path the provider appends.
    const parsed = at === -1 || /[;=\s?#]/.test(raw) ? null : URL.parse(raw);
    if (
      !ORG_ID.test(orgId) ||
      parsed === null ||
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      routes.some((r) => r.orgId === orgId)
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'must be comma-separated org_<id>=<http(s) base URL> pairs, each org once, no credentials or query, e.g. org_demo=http://model.internal:9212/v1',
      });
      return z.NEVER;
    }
    routes.push({ orgId, baseUrl: raw });
  }
  return routes;
});

/** REQ-719 part three: RELAY_ORG_AI_BASE_URL only in multi mode, never graded or recorded. */
export function orgAiRouteIssues(
  e: { readonly AI_PROVIDER: string },
  profile: RelayProfile,
  multi: boolean,
): { path: string; message: string }[] {
  const path = 'RELAY_ORG_AI_BASE_URL';
  if (profile === 'graded') return [{ path, message: 'is refused under the graded profile' }];
  if (!multi) return [{ path, message: 'needs RELAY_TENANCY=multi' }];
  if (e.AI_PROVIDER === 'recorded')
    return [{ path, message: 'makes live calls, which AI_PROVIDER=recorded never does' }];
  return [];
}
