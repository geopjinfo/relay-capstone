import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

// A small OpenID Connect provider for the api's OIDC tests (REQ-211 part two): discovery, JWKS
// and the token endpoint over real HTTP on loopback, so openid-client runs unmodified. The
// browser's trip to the authorization endpoint is `authorize()`, which plays a person approving
// and returns the query the provider would redirect back with.

export interface MockAccount {
  readonly sub: string;
  readonly email?: string;
  readonly email_verified?: boolean;
  readonly name?: string;
  /** RFC 8176 methods; absent means a password and a second factor, null leaves the claim out. */
  readonly amr?: readonly unknown[] | null;
  /** Seconds since the person last signed in at the provider; absent is 0, null omits auth_time. */
  readonly authAgeSeconds?: number | null;
  /** Extra claims a preset reads (REQ-472): Google's `hd`, a groups list. */
  readonly hd?: string;
  readonly groups?: readonly unknown[];
  readonly roles?: readonly unknown[];
}

interface Grant {
  readonly challenge: string;
  readonly redirectUri: string;
  readonly nonce: string;
  readonly account: MockAccount;
  readonly signWith: KeyObject;
  readonly iss: string | undefined;
  readonly aud: string | undefined;
  readonly expired: boolean;
}

export interface MockIdp {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** How many times the token endpoint was called. */
  tokenCalls(): number;
  /** While down, every endpoint, or only the one named, answers 503. */
  setDown(down: boolean, only?: '/jwks' | '/token'): void;
  /**
   * Approves the authorization request at `authUrl` for `account` and returns the callback's
   * query. `tamper` changes what the provider would put in the ID token or the redirect.
   */
  authorize(
    authUrl: string,
    account: MockAccount,
    tamper?: {
      readonly nonce?: string;
      readonly state?: string;
      readonly foreignKey?: boolean;
      readonly iss?: string;
      readonly aud?: string;
      readonly expired?: boolean;
    },
  ): string;
  close(): Promise<void>;
}

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

/** The account's ID token claims, with the MFA and auth_time defaults filled in. */
function accountClaims(account: MockAccount, now: number): Record<string, unknown> {
  const { amr, authAgeSeconds, ...rest } = account;
  return {
    ...rest,
    ...(amr === null ? {} : { amr: amr ?? ['pwd', 'mfa'] }),
    ...(authAgeSeconds === null ? {} : { auth_time: now - (authAgeSeconds ?? 0) }),
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  return Buffer.concat(chunks).toString('utf8');
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function startMockIdp(opts: { readonly redirectUri: string }): Promise<MockIdp> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
  const foreign = generateKeyPairSync('rsa', { modulusLength: 2_048 }).privateKey;
  const kid = 'test-key';
  const clientId = 'relay-test-client';
  const clientSecret = randomBytes(24).toString('base64url');
  const grants = new Map<string, Grant>();
  let calls = 0;
  let down: boolean | '/jwks' | '/token' = false;
  let issuer = '';

  const idToken = (grant: Grant): string => {
    const now = Math.floor(Date.now() / 1_000);
    const header = b64u(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
    const payload = b64u(
      JSON.stringify({
        iss: grant.iss ?? issuer,
        aud: grant.aud ?? clientId,
        iat: grant.expired ? now - 3_600 : now,
        exp: grant.expired ? now - 1_800 : now + 300,
        nonce: grant.nonce,
        ...accountClaims(grant.account, now),
      }),
    );
    const sig = sign('sha256', Buffer.from(`${header}.${payload}`), grant.signWith);
    return `${header}.${payload}.${b64u(sig)}`;
  };

  const token = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    calls += 1;
    const form = new URLSearchParams(await readBody(req));
    let id = form.get('client_id');
    let secret = form.get('client_secret');
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
    if (basic?.[1] !== undefined) {
      const [u, p] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
      id = decodeURIComponent(u ?? '');
      secret = decodeURIComponent(p ?? '');
    }
    if (id !== clientId || secret !== clientSecret) {
      json(res, 401, { error: 'invalid_client' });
      return;
    }
    const code = form.get('code') ?? '';
    const grant = grants.get(code);
    // A code is good once.
    grants.delete(code);
    const verifier = form.get('code_verifier') ?? '';
    if (
      form.get('grant_type') !== 'authorization_code' ||
      grant === undefined ||
      form.get('redirect_uri') !== grant.redirectUri ||
      b64u(createHash('sha256').update(verifier).digest()) !== grant.challenge
    ) {
      json(res, 400, { error: 'invalid_grant' });
      return;
    }
    json(res, 200, {
      access_token: randomBytes(16).toString('base64url'),
      token_type: 'Bearer',
      expires_in: 300,
      id_token: idToken(grant),
    });
  };

  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (down === true || down === path) {
      json(res, 503, { error: 'temporarily_unavailable' });
      return;
    }
    if (req.method === 'GET' && path === '/.well-known/openid-configuration') {
      json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        code_challenge_methods_supported: ['S256'],
      });
    } else if (req.method === 'GET' && path === '/jwks') {
      json(res, 200, {
        keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }],
      });
    } else if (req.method === 'POST' && path === '/token') {
      token(req, res).catch(() => {
        json(res, 500, { error: 'server_error' });
      });
    } else {
      json(res, 404, { error: 'not_found' });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock IdP has no port');
  issuer = `http://127.0.0.1:${String(address.port)}`;

  return {
    issuer,
    clientId,
    clientSecret,
    tokenCalls: () => calls,
    setDown: (d, only) => {
      down = d ? (only ?? true) : false;
    },
    authorize(authUrl, account, tamper = {}) {
      const u = new URL(authUrl);
      const p = u.searchParams;
      if (
        `${u.origin}${u.pathname}` !== `${issuer}/authorize` ||
        p.get('client_id') !== clientId ||
        p.get('response_type') !== 'code' ||
        p.get('code_challenge_method') !== 'S256' ||
        p.get('redirect_uri') !== opts.redirectUri ||
        !(p.get('scope') ?? '').split(' ').includes('openid')
      ) {
        throw new Error(`mock IdP refused the authorization request: ${authUrl}`);
      }
      const code = randomBytes(16).toString('base64url');
      grants.set(code, {
        challenge: p.get('code_challenge') ?? '',
        redirectUri: p.get('redirect_uri') ?? '',
        nonce: tamper.nonce ?? p.get('nonce') ?? '',
        account,
        signWith: tamper.foreignKey === true ? foreign : privateKey,
        iss: tamper.iss,
        aud: tamper.aud,
        expired: tamper.expired === true,
      });
      return new URLSearchParams({ code, state: tamper.state ?? p.get('state') ?? '' }).toString();
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err === undefined) resolve();
          else reject(err);
        });
      }),
  };
}
