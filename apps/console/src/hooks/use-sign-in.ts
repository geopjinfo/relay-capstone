import type { LoginRequest, SessionView } from '@relay/contract';
import { useApi } from '../api/api-context.js';

/** Local sign-in (REQ-211). The cookie-only call keeps a stored bearer token out of the login. */
export function useSignIn() {
  const { client } = useApi();
  return async (
    body: LoginRequest,
  ): Promise<{ session: SessionView; runEventSession: string | undefined }> => {
    const res = await client.request<SessionView>('/auth/login', {
      method: 'POST',
      body,
      cookieOnly: true,
    });
    return { session: res.body, runEventSession: res.runEventSession };
  };
}
