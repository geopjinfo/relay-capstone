import { MockAgent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { UpstreamError } from '@relay/engine';
import {
  GitHubSignInRefusedError,
  githubAuthorizeUrl,
  githubFinish,
  type GitHubSignInSettings,
} from '../../src/oauth/github-sign-in.js';

const signal = new AbortController().signal;
const json = { headers: { 'content-type': 'application/json' } };
let agent: MockAgent;

const settings = (): GitHubSignInSettings => ({
  clientId: 'Iv1.client',
  clientSecret: 'client-secret-value',
  redirectUrl: 'https://relay.example.test/auth/github/callback',
  timeoutMs: 1_000,
  dispatcher: agent,
  webOrigin: 'https://gh.example.test',
  apiOrigin: 'https://api.gh.example.test',
});

function setup(emails: object, opts: { tokenStatus?: number; token?: unknown } = {}) {
  agent = new MockAgent();
  agent.disableNetConnect();
  let form: Record<string, string> = {};
  agent
    .get('https://gh.example.test')
    .intercept({ path: '/login/oauth/access_token', method: 'POST' })
    .reply((o) => {
      form = Object.fromEntries(new URLSearchParams(typeof o.body === 'string' ? o.body : ''));
      return {
        statusCode: opts.tokenStatus ?? 200,
        data: opts.token ?? { access_token: 'gho_token', token_type: 'bearer' },
        responseOptions: json,
      };
    });
  const api = agent.get('https://api.gh.example.test');
  api
    .intercept({ path: '/user', method: 'GET' })
    .reply(200, { id: 583231, login: 'octocat', name: 'The Octocat' }, json);
  api.intercept({ path: '/user/emails', method: 'GET' }).reply(200, emails, json);
  return { form: () => form };
}

afterEach(async () => {
  await agent.close();
});

describe('GitHub sign-in client (REQ-722, D-2134)', () => {
  it('REQ-722: the authorize link asks for read-only scopes with state and an S256 challenge', () => {
    agent = new MockAgent();
    const url = githubAuthorizeUrl(settings(), { state: 'st', codeChallenge: 'ch' });
    expect(url.origin + url.pathname).toBe('https://gh.example.test/login/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'Iv1.client',
      redirect_uri: 'https://relay.example.test/auth/github/callback',
      scope: 'read:user user:email',
      state: 'st',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      allow_signup: 'false',
    });
  });

  it('REQ-722: the account is the numeric id with the verified primary email, and the verifier is sent', async () => {
    const seen = setup([
      { email: 'other@example.com', primary: false, verified: true },
      { email: 'Octo@Example.com', primary: true, verified: true },
    ]);
    await expect(githubFinish(settings(), 'code-1', 'verifier-1', signal)).resolves.toEqual({
      subject: '583231',
      login: 'octocat',
      name: 'The Octocat',
      verifiedEmail: 'octo@example.com',
    });
    expect(seen.form()).toMatchObject({ code: 'code-1', code_verifier: 'verifier-1' });
  });

  it('REQ-722: an unverified primary email is no email at all', async () => {
    setup([
      { email: 'octo@example.com', primary: true, verified: false },
      { email: 'other@example.com', primary: false, verified: true },
    ]);
    const account = await githubFinish(settings(), 'code-1', 'v', signal);
    expect(account.verifiedEmail).toBeNull();
  });

  it('REQ-722: a refused code (200 with an error) is a refusal, a 5xx is an outage', async () => {
    agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get('https://gh.example.test')
      .intercept({ path: '/login/oauth/access_token', method: 'POST' })
      .reply(200, { error: 'bad_verification_code' }, json);
    await expect(githubFinish(settings(), 'c', 'v', signal)).rejects.toBeInstanceOf(
      GitHubSignInRefusedError,
    );
    await agent.close();
    agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get('https://gh.example.test')
      .intercept({ path: '/login/oauth/access_token', method: 'POST' })
      .reply(502, 'bad gateway');
    await expect(githubFinish(settings(), 'c', 'v', signal)).rejects.toBeInstanceOf(UpstreamError);
  });
});
