import type { ApiKeyRepository, UserRepository } from '@relay/db';
import type { AuditSource } from './audit-source.js';

/** The same `type:id` an audit row's actor reads as, so one person is one author everywhere. */
export const principalOf = (s: AuditSource): string =>
  s.actorId === null ? s.actorType : `${s.actorType}:${s.actorId}`;

/** What other people see for the caller: a user's email, `API key <name>`, or `Demo token`. */
export async function actorLabel(
  repos: {
    readonly users: Pick<UserRepository, 'get'>;
    readonly apiKeys: Pick<ApiKeyRepository, 'get'>;
  },
  s: AuditSource,
): Promise<string> {
  if (s.actorType === 'user' && s.actorId !== null) {
    return (await repos.users.get(s.actorId))?.email ?? 'A signed-in user';
  }
  if (s.actorType === 'api_key' && s.actorId !== null) {
    const key = await repos.apiKeys.get(s.actorId);
    return key === null ? 'An API key' : `API key ${key.name}`;
  }
  return s.actorType === 'demo_token' ? 'Demo token' : 'Relay';
}
