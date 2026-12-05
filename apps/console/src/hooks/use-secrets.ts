import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { getSecret, listSecrets, putSecret, revokeSecretVersion } from '../api/endpoints.js';
import { queryKeys } from './query-keys.js';

/**
 * The secrets list (REQ-223, REQ-437). `save` is a plain call, not a mutation, so the value
 * never sits in mutation variables or devtools; it resolves once the list rereads and audit is
 * marked stale.
 */
export function useSecrets() {
  const { client } = useApi();
  const cache = useQueryClient();
  const secrets = useQuery({
    queryKey: queryKeys.secrets(),
    queryFn: ({ signal }) => listSecrets(client, signal),
  });
  const refresh = async (): Promise<void> => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.secrets() }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  };
  const save = async (name: string, value: string): Promise<void> => {
    await putSecret(client, name, { value });
    await refresh();
  };
  return { secrets, save, refresh };
}

/** One secret's versions; `revoked` runs once a revoke succeeds, and the caller rereads there. */
export function useSecretVersions(name: string, revoked: () => Promise<void>) {
  const { client } = useApi();
  const detail = useQuery({
    queryKey: queryKeys.secret(name),
    queryFn: ({ signal }) => getSecret(client, name, signal),
  });
  const revoke = useMutation({
    mutationFn: (version: number) => revokeSecretVersion(client, name, version),
    onSuccess: revoked,
  });
  return { detail, revoke };
}
