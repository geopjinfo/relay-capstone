import { API_KEY_SCOPES, type ApiKeyScope } from '@relay/contract';

export const KEY_CREATE_USAGE =
  'usage: key-create --name <name> --scope <scope>[,<scope>…] [--scope …] [--expires-in-days <1-3650>]';

export interface KeyCreateArgs {
  readonly name: string;
  readonly scopes: readonly ApiKeyScope[];
  readonly expiresInDays: number | null;
}

const isScope = (s: string): s is ApiKeyScope => API_KEY_SCOPES.some((k) => k === s);

/**
 * The operator tool's arguments (REQ-276): the same rules as `POST /api-keys`, so a key made here
 * is one the console could have made. Each problem is named; none echoes a value back.
 */
export function parseKeyCreateArgs(values: {
  readonly name?: string | undefined;
  readonly scope?: readonly string[] | undefined;
  readonly 'expires-in-days'?: string | undefined;
}):
  | { readonly ok: true; readonly args: KeyCreateArgs }
  | { readonly ok: false; readonly error: string } {
  const name = values.name?.trim() ?? '';
  if (name.length === 0 || name.length > 100) {
    return { ok: false, error: '--name must be 1 to 100 characters' };
  }
  const raw = (values.scope ?? []).flatMap((s) => s.split(',')).map((s) => s.trim());
  if (raw.length === 0) {
    return { ok: false, error: `--scope is required, one or more of ${API_KEY_SCOPES.join(', ')}` };
  }
  const unknown = raw.filter((s) => !isScope(s));
  if (unknown.length > 0) {
    return { ok: false, error: `--scope must be one of ${API_KEY_SCOPES.join(', ')}` };
  }
  const scopes = [...new Set(raw.filter(isScope))];
  const days = values['expires-in-days'];
  if (days === undefined) return { ok: true, args: { name, scopes, expiresInDays: null } };
  if (!/^\d{1,4}$/.test(days) || Number(days) < 1 || Number(days) > 3_650) {
    return { ok: false, error: '--expires-in-days must be a whole number from 1 to 3650' };
  }
  return { ok: true, args: { name, scopes, expiresInDays: Number(days) } };
}
