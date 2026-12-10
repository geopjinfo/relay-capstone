import { UpstreamError } from '@relay/engine';
import {
  GITHUB_ISSUER,
  GitHubSignInRefusedError,
  githubAuthorizeUrl,
  githubFinish,
} from '@relay/clients';
import type { ProviderClientSettings } from '../config.js';
import {
  createOidcProvider,
  OidcRejectedError,
  OidcUnavailableError,
  type OidcProvider,
} from '../lib/oidc-client.js';
import { GOOGLE_ISSUER, s256, type SignInProviderClient } from '../lib/sign-in-providers.js';

// The Google and GitHub sign-in clients (REQ-722, D-2134). Google is OpenID Connect, through the
// same openid-client adapter as the install's SSO; GitHub is plain OAuth2 (packages/clients).
// Both throw the OIDC adapter's two errors, so the service tells an outage from a refusal the
// same way for each.

export function googleClient(s: ProviderClientSettings): SignInProviderClient {
  const oidc: OidcProvider = createOidcProvider({
    issuer: new URL(GOOGLE_ISSUER),
    clientId: s.clientId,
    clientSecret: s.clientSecret,
    redirectUrl: new URL(s.redirectUrl),
    allowInsecure: false,
    timeoutMs: s.timeoutMs,
    // A linked Google account is a sign-in method of its own (D-2134); linking needs a fresh
    // sign-in, so a stolen session can't add one.
    mfa: 'idp',
    preset: 'google',
  });
  return {
    name: 'google',
    issuer: GOOGLE_ISSUER,
    async begin(flow) {
      const { url } = await oidc.begin(flow.maxAgeSeconds, flow);
      // Lets a person with several Google accounts pick, rather than reuse the last one.
      url.searchParams.set('prompt', 'select_account');
      return url;
    },
    async finish(callbackQuery, flow) {
      const account = await oidc.finish(callbackQuery, flow, flow.maxAgeSeconds);
      const verifiedEmail =
        account.emailVerified && account.email !== null ? account.email.toLowerCase() : null;
      return {
        issuer: account.issuer,
        subject: account.subject,
        verifiedEmail,
        emailLinkable:
          verifiedEmail !== null &&
          (verifiedEmail.endsWith('@gmail.com') || account.hostedDomain !== null),
        name: account.name,
      };
    },
  };
}

export function githubClient(s: ProviderClientSettings): SignInProviderClient {
  const settings = {
    clientId: s.clientId,
    clientSecret: s.clientSecret,
    redirectUrl: s.redirectUrl,
    timeoutMs: s.timeoutMs,
  };
  return {
    name: 'github',
    issuer: GITHUB_ISSUER,
    begin(flow) {
      return Promise.resolve(
        githubAuthorizeUrl(settings, {
          state: flow.state,
          codeChallenge: s256(flow.codeVerifier),
        }),
      );
    },
    async finish(callbackQuery, flow) {
      const query = new URLSearchParams(callbackQuery);
      const code = query.get('code');
      // GitHub sends `error` back when the person declines.
      if (query.get('state') !== flow.state) throw new OidcRejectedError('state does not match');
      if (code === null || code === '' || code.length > 512) {
        throw new OidcRejectedError(`no code (${query.get('error')?.slice(0, 60) ?? 'none'})`);
      }
      try {
        const account = await githubFinish(
          settings,
          code,
          flow.codeVerifier,
          AbortSignal.timeout(s.timeoutMs * 3),
        );
        return {
          issuer: GITHUB_ISSUER,
          subject: account.subject,
          verifiedEmail: account.verifiedEmail,
          // GitHub's verified flag is on the primary address it still holds.
          emailLinkable: account.verifiedEmail !== null,
          name: account.name ?? account.login,
        };
      } catch (err) {
        if (err instanceof GitHubSignInRefusedError) {
          throw new OidcRejectedError('GitHub refused the sign-in', { cause: err });
        }
        if (err instanceof UpstreamError) {
          throw new OidcUnavailableError('GitHub unreachable', { cause: err });
        }
        throw err;
      }
    },
  };
}
