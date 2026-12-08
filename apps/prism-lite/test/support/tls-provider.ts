import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// An OpenAI-compatible provider over HTTPS on loopback, for drills that run the real connection
// client (REQ-427). Connections take only https base URLs, so it serves a throwaway self-signed
// certificate for `localhost`; the gateway process trusts it through NODE_EXTRA_CA_CERTS. Like
// some real providers, it repeats a rejected key in its error, and it repeats an accepted key in
// an answer when the prompt asks, so a test can show neither reaches a log, span or row.

export const ECHO_KEY = 'ECHO-THE-KEY';

export interface TlsProvider {
  /** `https://localhost:<port>/v1`, as an allowlist entry spells it. */
  readonly baseUrl: string;
  /** `localhost:<port>`, the connection client's guard entry. */
  readonly allowEntry: string;
  /** The certificate file to hand the gateway as NODE_EXTRA_CA_CERTS. */
  readonly caFile: string;
  /** Keys answered with a completion; any other gets a 401. */
  readonly accepted: Set<string>;
  /** Every prompt text the provider was sent, in order. */
  readonly prompts: string[];
  /** Holds every answer until the returned function is called, for a race that needs all calls in flight. */
  holdAnswers(): () => void;
  stop(): Promise<void>;
}

const textOf = (body: unknown): string => JSON.stringify(body);

export async function startTlsProvider(answer: string): Promise<TlsProvider> {
  const dir = mkdtempSync(join(tmpdir(), 'tls-provider-'));
  const keyFile = join(dir, 'key.pem');
  const caFile = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyFile,
      '-out',
      caFile,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
    ],
    // Piped, so a missing or too old openssl (needs 1.1.1 for -addext) says why it failed.
    { stdio: 'pipe' },
  );
  const accepted = new Set<string>();
  const prompts: string[] = [];
  let held: Promise<void> | undefined;
  const server: Server = createServer(
    { key: readFileSync(keyFile), cert: readFileSync(caFile) },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const key = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        const raw = Buffer.concat(chunks).toString('utf8');
        prompts.push(raw);
        const reply = (status: number, body: unknown) => {
          void (held ?? Promise.resolve()).then(() => {
            res.writeHead(status, { 'content-type': 'application/json' }).end(textOf(body));
          });
        };
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
          reply(404, { error: { message: 'not found' } });
        } else if (!accepted.has(key)) {
          reply(401, {
            error: { message: `Incorrect API key provided: ${key}`, type: 'invalid_request_error' },
          });
        } else {
          reply(200, {
            id: 'cmpl-tls',
            object: 'chat.completion',
            model: 'chat-model',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: raw.includes(ECHO_KEY) ? `Your key is ${key}` : answer,
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
          });
        }
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('tls provider did not bind');
  const port = String(addr.port);
  return {
    baseUrl: `https://localhost:${port}/v1`,
    allowEntry: `localhost:${port}`,
    caFile,
    accepted,
    prompts,
    holdAnswers: () => {
      let release: () => void = () => undefined;
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        held = undefined;
        release();
      };
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      }),
  };
}
