import type { SideEffectClient } from '@relay/engine';

/**
 * The order_action executor's client (REQ-545, D-1020): every call it makes to the mock world
 * carries `Authorization: Bearer <ORDER_ACTION_TOKEN>`, which TrustDesk's refund review tool
 * requires. Only order_action gets this client, and a workflow can't read worker env, so no
 * http_request step can present the token. A request to any other origin goes out untouched.
 */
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
