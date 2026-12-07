import type { WorkspaceRole } from '@relay/contract';

/** The providers Relay ships settings for (REQ-472). Anything else sets RELAY_OIDC_ISSUER. */
export const OIDC_PRESETS = ['google', 'entra', 'okta'] as const;
export type OidcPreset = (typeof OIDC_PRESETS)[number];

/** The roles a group can map to. Owner is never granted or taken by a provider's group. */
export const MAPPABLE_ROLES = ['admin', 'editor', 'approver', 'viewer'] as const;
export type MappableRole = (typeof MAPPABLE_ROLES)[number];

const RANK: Readonly<Record<MappableRole, number>> = {
  viewer: 0,
  approver: 1,
  editor: 2,
  admin: 3,
};

// A tenant id. Entra's discovery and ID tokens name the tenant by its GUID, so a domain would
// never match the issuer. The consumers tenant is refused: any personal Microsoft account is in it.
const ENTRA_TENANT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTRA_CONSUMERS = '9188040d-6c67-4c5b-b112-36a304b66dad';
export const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** Two issuers are the same once parsed: case of the host and a bare trailing slash don't count. */
function sameIssuer(a: string, b: string): boolean {
  const x = URL.parse(a);
  const y = URL.parse(b);
  return x !== null && y !== null && x.href === y.href;
}

export const GOOGLE_ISSUER = 'https://accounts.google.com';

export interface PresetInput {
  readonly preset: OidcPreset;
  readonly issuer: string | undefined;
  readonly tenant: string | undefined;
  readonly domain: string | undefined;
}

export type PresetIssuer =
  | { readonly ok: true; readonly issuer: string }
  | { readonly ok: false; readonly path: string; readonly message: string };

/**
 * The issuer a preset implies. Google has one issuer; Entra ID's comes from the tenant; Okta's
 * is the org's own authorization server unless RELAY_OIDC_ISSUER names a custom one on the
 * same domain.
 */
export function presetIssuer(input: PresetInput): PresetIssuer {
  switch (input.preset) {
    case 'google':
      if (input.issuer !== undefined && !sameIssuer(input.issuer, GOOGLE_ISSUER))
        return {
          ok: false,
          path: 'RELAY_OIDC_ISSUER',
          message: `must be ${GOOGLE_ISSUER} or unset with RELAY_OIDC_PRESET=google`,
        };
      return { ok: true, issuer: GOOGLE_ISSUER };
    case 'entra': {
      if (
        input.tenant === undefined ||
        !ENTRA_TENANT.test(input.tenant) ||
        input.tenant.toLowerCase() === ENTRA_CONSUMERS
      )
        return {
          ok: false,
          path: 'RELAY_OIDC_TENANT',
          message:
            'with RELAY_OIDC_PRESET=entra, must be the directory (tenant) id GUID, never common, organizations, consumers or the consumers tenant',
        };
      const issuer = `https://login.microsoftonline.com/${input.tenant.toLowerCase()}/v2.0`;
      if (input.issuer !== undefined && !sameIssuer(input.issuer, issuer))
        return {
          ok: false,
          path: 'RELAY_OIDC_ISSUER',
          message: `must be ${issuer} or unset with RELAY_OIDC_PRESET=entra`,
        };
      return { ok: true, issuer };
    }
    case 'okta': {
      if (input.domain === undefined || !HOSTNAME.test(input.domain))
        return {
          ok: false,
          path: 'RELAY_OIDC_DOMAIN',
          message: 'with RELAY_OIDC_PRESET=okta, must be the Okta org host, such as acme.okta.com',
        };
      const org = `https://${input.domain.toLowerCase()}`;
      if (input.issuer === undefined) return { ok: true, issuer: org };
      // A custom authorization server lives under the org: https://acme.okta.com/oauth2/<id>.
      // Parsed first, so another host or a dot segment can't pass as one of the org's paths.
      const given = URL.parse(input.issuer);
      if (
        given !== null &&
        given.protocol === 'https:' &&
        given.origin === org &&
        given.username === '' &&
        given.password === '' &&
        (given.pathname === '/' || /^\/oauth2\/[A-Za-z0-9_-]+\/?$/.test(given.pathname))
      )
        return { ok: true, issuer: input.issuer };
      return {
        ok: false,
        path: 'RELAY_OIDC_ISSUER',
        message: `must be ${org} or one of its /oauth2/ servers with RELAY_OIDC_PRESET=okta`,
      };
    }
  }
}

export type GroupRoles = ReadonlyMap<string, MappableRole>;

const isMappable = (v: unknown): v is MappableRole => MAPPABLE_ROLES.some((role) => role === v);

/** RELAY_OIDC_GROUP_ROLES: a JSON object of 1 to 100 group names or ids to a role, or null. */
export function parseGroupRoles(text: string): GroupRoles | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed);
  if (entries.length === 0 || entries.length > 100) return null;
  const roles = new Map<string, MappableRole>();
  for (const [group, role] of entries) {
    if (group === '' || group.length > 256 || !isMappable(role)) return null;
    roles.set(group, role);
  }
  return roles;
}

/** The highest role any of the account's groups maps to, or null when none of them is mapped. */
export function roleForGroups(groups: readonly string[], map: GroupRoles): MappableRole | null {
  let best: MappableRole | null = null;
  for (const group of groups) {
    const role = map.get(group);
    if (role !== undefined && (best === null || RANK[role] > RANK[best])) best = role;
  }
  return best;
}

/** Whether a role is one a group mapping may change: never an owner's. */
export function mappable(role: WorkspaceRole): role is MappableRole {
  return isMappable(role);
}
