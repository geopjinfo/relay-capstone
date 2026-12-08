import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import type { MockLedger } from './mock-ledger.js';
import { isRecord, lookup, PLACEHOLDER, readBody, rendered, send } from './scripted-model.js';

/**
 * The demo's mock GitHub (REQ-509 part three, D-1713): it answers a showcase template's GitHub
 * call with that template's own sample answer, as the scripted model does for its ai steps. A
 * request no sample fits is refused with a 422 and fails the step; it never makes a pull request
 * up. It checks the bearer token the demo stored as the template's secret, so the step really
 * reads it from the secrets store.
 */
export const GITHUB_API = 'https://api.github.com';

interface GithubSample {
  readonly name: string;
  /** The request body the sample's input renders to; fields built from earlier steps are absent. */
  readonly expect: Readonly<Record<string, string>>;
  readonly status: number;
  readonly body: unknown;
}

interface GithubCall {
  readonly templateId: string;
  readonly nodeId: string;
  readonly method: string;
  readonly path: string;
  readonly samples: readonly GithubSample[];
}

export type GithubAnswer =
  | { readonly ok: true; readonly status: number; readonly body: unknown; readonly sample: string }
  | {
      readonly ok: false;
      readonly status: 404 | 422;
      readonly code: 'no_call' | 'no_sample' | 'ambiguous';
      readonly message: string;
    };

/** A template body field rendered from the trigger alone, or undefined if it reads anything else. */
function fromTrigger(template: string, triggerBody: unknown): string | undefined {
  let out = '';
  let last = 0;
  for (const m of template.matchAll(PLACEHOLDER)) {
    const parts = (m[1] ?? '').split('.');
    if (parts[0] !== 'trigger' || parts[1] !== 'body') return undefined;
    const value = rendered(lookup(triggerBody, parts.slice(2)));
    if (value === undefined) return undefined;
    out += template.slice(last, m.index) + value;
    last = m.index + m[0].length;
  }
  return out + template.slice(last);
}

/** Every showcase http step that calls api.github.com and has at least one sample answer. */
export function githubCallsFromManifests(manifests: readonly unknown[]): readonly GithubCall[] {
  const calls: GithubCall[] = [];
  for (const m of manifests) {
    if (!isRecord(m) || !isRecord(m['definition'])) continue;
    const def = m['definition'];
    const templateId = typeof m['id'] === 'string' ? m['id'] : String(def['id']);
    const nodes = Array.isArray(def['nodes']) ? def['nodes'] : [];
    const samples = Array.isArray(m['samples']) ? m['samples'] : [];
    for (const node of nodes) {
      if (!isRecord(node) || node['type'] !== 'http_request' || !isRecord(node['params'])) continue;
      const params = node['params'];
      const url = typeof params['url'] === 'string' ? URL.parse(params['url']) : null;
      if (url === null || url.origin !== GITHUB_API || typeof node['id'] !== 'string') continue;
      const nodeId = node['id'];
      const bodyTemplate = isRecord(params['body']) ? params['body'] : {};
      const answers: GithubSample[] = [];
      for (const s of samples) {
        if (!isRecord(s) || !isRecord(s['fixtures'])) continue;
        const http = s['fixtures']['http'];
        const own = isRecord(http) ? http[nodeId] : undefined;
        if (!isRecord(own) || typeof own['status'] !== 'number') continue;
        const triggerBody = lookup(s['fixtures'], ['trigger', 'body']);
        const expect: Record<string, string> = {};
        for (const [key, value] of Object.entries(bodyTemplate)) {
          if (typeof value !== 'string') continue;
          const r = fromTrigger(value, triggerBody);
          if (r !== undefined) expect[key] = r;
        }
        answers.push({
          name: typeof s['name'] === 'string' ? s['name'] : '(unnamed)',
          expect,
          status: own['status'],
          body: own['body'],
        });
      }
      if (answers.length > 0)
        calls.push({
          templateId,
          nodeId,
          method: typeof params['method'] === 'string' ? params['method'].toUpperCase() : 'GET',
          path: url.pathname,
          samples: answers,
        });
    }
  }
  return calls;
}

/**
 * The sample answer for a request. A sample fits when every body field its input decides is the
 * same in the request; fields built from earlier steps (the AI summary) match anything. Two
 * fitting samples with different answers are refused rather than picked between.
 */
export function githubAnswerFor(
  calls: readonly GithubCall[],
  method: string,
  path: string,
  body: unknown,
): GithubAnswer {
  const fits: GithubSample[] = [];
  let callMatched = false;
  for (const call of calls) {
    if (call.method !== method || call.path !== path) continue;
    callMatched = true;
    for (const sample of call.samples) {
      const agrees = Object.entries(sample.expect).every(
        ([key, value]) => isRecord(body) && body[key] === value,
      );
      if (agrees) fits.push(sample);
    }
  }
  if (!callMatched)
    return {
      ok: false,
      status: 404,
      code: 'no_call',
      message: 'no showcase step makes this call',
    };
  const first = fits[0];
  if (first === undefined)
    return {
      ok: false,
      status: 422,
      code: 'no_sample',
      message: 'the demo GitHub only answers the showcase samples; this request matches none',
    };
  const answer = JSON.stringify([first.status, first.body]);
  if (fits.some((f) => JSON.stringify([f.status, f.body]) !== answer))
    return {
      ok: false,
      status: 422,
      code: 'ambiguous',
      message: 'samples with different answers fit this request',
    };
  return { ok: true, status: first.status, body: first.body, sample: first.name };
}

const sameSecret = (given: string | undefined, expected: string): boolean => {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export interface MockGithubOptions {
  readonly calls: readonly GithubCall[];
  /** The whole Authorization header the demo stored as the template's secret. */
  readonly authorization: string;
  readonly host: string;
  readonly port: number;
  readonly log: Logger;
  /** Postgres ledger and key reservation (REQ-574); without it the mock keeps nothing. */
  readonly ledger?: MockLedger;
}

const IDEMPOTENCY_KEY_MAX = 255;

export function mockGithub(opts: MockGithubOptions) {
  let server: Server | undefined;
  let opened = 0;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (req.method === 'GET' && path === '/health') {
      send(res, 200, { status: 'ok', calls: opts.calls.length, opened });
      return;
    }
    if (!sameSecret(req.headers.authorization, opts.authorization)) {
      send(res, 401, { message: 'Bad credentials' });
      return;
    }
    let body: unknown;
    try {
      body = await readBody(req);
    } catch {
      send(res, 400, { message: 'Problems parsing JSON' });
      return;
    }
    const found = githubAnswerFor(opts.calls, req.method ?? 'GET', path, body);
    if (!found.ok) {
      opts.log.warn({ code: found.code, path }, 'mock GitHub refused a request');
      send(res, found.status, { message: found.message, code: found.code });
      return;
    }
    const key = req.headers['idempotency-key'];
    if (typeof key === 'string' && key.length > IDEMPOTENCY_KEY_MAX) {
      send(res, 400, { message: 'Idempotency-Key is too long', code: 'idempotency_key_invalid' });
      return;
    }
    if (opts.ledger !== undefined) {
      let kept;
      try {
        kept = await opts.ledger.record({
          idempotencyKey: typeof key === 'string' && key !== '' ? key : undefined,
          method: req.method ?? 'GET',
          path,
          request: body,
          status: found.status,
          body: found.body,
          sample: found.sample,
        });
      } catch (err) {
        // Usually nothing was stored and the retry runs the call once; if the commit landed
        // unseen, the retry gets it replayed.
        opts.log.error({ err }, 'mock GitHub could not write its ledger');
        send(res, 503, { message: 'Service unavailable', code: 'ledger_unavailable' });
        return;
      }
      if (kept.kind === 'key_reused') {
        send(res, 422, {
          message: 'This Idempotency-Key was already used with a different request',
          code: 'idempotency_key_reused',
        });
        return;
      }
      if (kept.kind === 'replayed') {
        opts.log.info({ status: kept.status }, 'mock GitHub replayed a stored answer');
        send(res, kept.status, kept.body, { 'idempotent-replayed': 'true' });
        return;
      }
    }
    if (found.status >= 200 && found.status < 300) opened++;
    opts.log.info({ sample: found.sample, status: found.status }, 'mock GitHub answered');
    send(res, found.status, found.body);
  }

  return {
    /** Pull requests the mock opened since it started; `/health` reports it, for drills. */
    opened: (): number => opened,
    start(): Promise<number> {
      return new Promise((resolve, reject) => {
        const s = createServer((req, res) => {
          handle(req, res).catch((err: unknown) => {
            opts.log.error({ err }, 'mock GitHub failed');
            if (!res.headersSent) send(res, 500, { message: 'mock GitHub failed' });
          });
        });
        s.once('error', reject);
        s.listen(opts.port, opts.host, () => {
          server = s;
          const address = s.address();
          resolve(typeof address === 'object' && address !== null ? address.port : opts.port);
        });
      });
    },
    stop(): Promise<void> {
      return new Promise((resolve) => {
        if (server === undefined) {
          resolve();
          return;
        }
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
