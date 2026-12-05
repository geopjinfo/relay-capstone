import type { SideEffectClient } from '@relay/engine';

/** order_action's client: a workflow can't read worker env, so no other step has the token (D-1020). */
export function withOrderActionCredential(
  client: SideEffectClient,
  opts: { readonly token: string | null; readonly baseUrl: string },
): SideEffectClient {
  const { token } = opts;
  if (token === null) return client;
  const origin = new URL(opts.baseUrl).origin;
  return {
    send(request, signal) {
      if (new URL(request.url).origin !== origin) return client.send(request, signal);
      return client.send(
        { ...request, headers: { ...request.headers, authorization: `Bearer ${token}` } },
        signal,
      );
    },
  };
}
