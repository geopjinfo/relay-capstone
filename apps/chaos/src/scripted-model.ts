import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Logger } from 'pino';

/**
 * The demo's scripted model (REQ-509, D-1711): an OpenAI-compatible chat endpoint that answers
 * an `ai` step of a showcase template with that template's own sample answer. It never makes an
 * answer up: a prompt that matches no template step, or matches no sample, is refused with a 422,
 * which fails the step. The engine still checks every answer against the step's schema, and the
 * input guard still runs before any call, so both do their real work on the demo.
 */
export const SCRIPTED_MODEL = 'relay-demo-scripted';

export const PLACEHOLDER = /\{\{\s*([^}]+?)\s*\}\}/g;
const MAX_BODY_BYTES = 256 * 1024;

interface Sample {
  readonly name: string;
  readonly body: unknown;
  readonly answer: unknown;
}

interface ScriptedStep {
  readonly templateId: string;
  readonly nodeId: string;
  readonly pattern: RegExp;
  /** The path behind each capture group, in order: `trigger.body.x` or another template path. */
  readonly paths: readonly string[];
  readonly samples: readonly Sample[];
}

export type ScriptedAnswer =
  | { readonly ok: true; readonly answer: unknown; readonly step: string; readonly sample: string }
  | {
      readonly ok: false;
      readonly code: 'no_step' | 'no_sample' | 'ambiguous';
      readonly message: string;
    };

export const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function lookup(root: unknown, path: readonly string[]): unknown {
  let at = root;
  for (const key of path) {
    if (!isRecord(at)) return undefined;
    at = at[key];
  }
  return at;
}

// The template engine's own rendering of a scalar: strings as they are, other values as JSON.
export const rendered = (v: unknown): string | undefined =>
  v === undefined ? undefined : typeof v === 'string' ? v : JSON.stringify(v);

/** Every `ai` step of the given template manifests that has at least one sample answer. */
export function scriptFromManifests(manifests: readonly unknown[]): readonly ScriptedStep[] {
  const steps: ScriptedStep[] = [];
  for (const m of manifests) {
    if (!isRecord(m) || !isRecord(m['definition'])) continue;
    const def = m['definition'];
    const templateId = typeof m['id'] === 'string' ? m['id'] : String(def['id']);
    const nodes = Array.isArray(def['nodes']) ? def['nodes'] : [];
    const samples = Array.isArray(m['samples']) ? m['samples'] : [];
    for (const node of nodes) {
      if (!isRecord(node) || node['type'] !== 'ai' || !isRecord(node['params'])) continue;
      const prompt = node['params']['prompt'];
      if (typeof prompt !== 'string' || typeof node['id'] !== 'string') continue;
      const nodeId = node['id'];
      const paths: string[] = [];
      let source = '';
      let last = 0;
      for (const match of prompt.matchAll(PLACEHOLDER)) {
        source += escape(prompt.slice(last, match.index));
        source += '([\\s\\S]*?)';
        paths.push(match[1] ?? '');
        last = match.index + match[0].length;
      }
      source += escape(prompt.slice(last));
      const answers: Sample[] = [];
      for (const s of samples) {
        if (!isRecord(s) || !isRecord(s['fixtures'])) continue;
        const ai = s['fixtures']['ai'];
        const own = isRecord(ai) ? ai[nodeId] : undefined;
        if (!isRecord(own) || !('answer' in own)) continue;
        answers.push({
          name: typeof s['name'] === 'string' ? s['name'] : '(unnamed)',
          body: lookup(s['fixtures'], ['trigger', 'body']),
          answer: own['answer'],
        });
      }
      if (answers.length > 0)
        steps.push({
          templateId,
          nodeId,
          pattern: new RegExp(`^${source}$`),
          paths,
          samples: answers,
        });
    }
  }
  return steps;
}

/** Every `templates/<id>/manifest.json` that marks itself a showcase. */
export function loadShowcaseManifests(templatesDir: string): readonly unknown[] {
  const manifests: unknown[] = [];
  for (const entry of readdirSync(templatesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = `${templatesDir}/${entry.name}/manifest.json`;
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    // A broken manifest stops the controller: skipping it would leave a showcase failing every run.
    const manifest: unknown = JSON.parse(raw);
    if (isRecord(manifest) && isRecord(manifest['showcase'])) manifests.push(manifest);
  }
  return manifests;
}

export const loadShowcaseScript = (templatesDir: string): readonly ScriptedStep[] =>
  scriptFromManifests(loadShowcaseManifests(templatesDir));

/**
 * The sample answer for a resolved prompt. A sample fits when every `trigger.body` value the
 * prompt quotes is that sample's value; other placeholders (earlier steps' outputs) match
 * anything. Two fitting samples with different answers are refused rather than picked between.
 */
export function answerFor(script: readonly ScriptedStep[], prompt: string): ScriptedAnswer {
  const fits: { step: ScriptedStep; sample: Sample }[] = [];
  let stepMatched = false;
  for (const step of script) {
    const m = step.pattern.exec(prompt);
    if (m === null) continue;
    stepMatched = true;
    for (const sample of step.samples) {
      const agrees = step.paths.every((path, i) => {
        const parts = path.split('.');
        if (parts[0] !== 'trigger' || parts[1] !== 'body') return true;
        return rendered(lookup(sample.body, parts.slice(2))) === m[i + 1];
      });
      if (agrees) fits.push({ step, sample });
    }
  }
  if (!stepMatched)
    return { ok: false, code: 'no_step', message: 'no showcase step has this prompt' };
  const first = fits[0];
  if (first === undefined)
    return {
      ok: false,
      code: 'no_sample',
      message: 'the scripted demo model only answers the showcase samples; this input matches none',
    };
  const answer = JSON.stringify(first.sample.answer);
  if (fits.some((f) => JSON.stringify(f.sample.answer) !== answer))
    return {
      ok: false,
      code: 'ambiguous',
      message: 'samples with different answers fit this input',
    };
  return {
    ok: true,
    answer: first.sample.answer,
    step: `${first.step.templateId}/${first.step.nodeId}`,
    sample: first.sample.name,
  };
}

/** The resolved prompt: the first user message, which the engine sends after its system wrapper. */
export function promptOf(body: unknown): string | undefined {
  if (!isRecord(body) || !Array.isArray(body['messages'])) return undefined;
  for (const msg of body['messages']) {
    if (isRecord(msg) && msg['role'] === 'user' && typeof msg['content'] === 'string')
      return msg['content'];
  }
  return undefined;
}

export interface ScriptedModelOptions {
  readonly script: readonly ScriptedStep[];
  readonly host: string;
  readonly port: number;
  readonly log: Logger;
}

export function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  // A sample with no body answers null, the same as its replay from the ledger.
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, {
    ...headers,
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

const refuse = (res: ServerResponse, status: number, type: string, message: string): void => {
  send(res, status, { error: { type, message } });
};

export async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new RangeError('body too large');
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function scriptedModel(opts: ScriptedModelOptions) {
  let server: Server | undefined;
  let calls = 0;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/health') {
      send(res, 200, { status: 'ok', model: SCRIPTED_MODEL, steps: opts.script.length });
      return;
    }
    if (req.method !== 'POST' || path !== '/v1/chat/completions') {
      refuse(res, 404, 'not_found', 'only POST /v1/chat/completions');
      return;
    }
    let body: unknown;
    try {
      body = await readBody(req);
    } catch {
      refuse(res, 400, 'invalid_request', 'body must be JSON under 256 KiB');
      return;
    }
    const prompt = promptOf(body);
    if (prompt === undefined) {
      refuse(res, 400, 'invalid_request', 'no user message');
      return;
    }
    const found = answerFor(opts.script, prompt);
    if (!found.ok) {
      opts.log.warn({ code: found.code }, 'scripted model refused a prompt');
      refuse(res, 422, found.code, found.message);
      return;
    }
    calls++;
    const content = JSON.stringify(found.answer);
    const promptTokens = Math.ceil(prompt.length / 4);
    const completionTokens = Math.ceil(content.length / 4);
    opts.log.info({ step: found.step, sample: found.sample }, 'scripted model answered');
    send(res, 200, {
      id: `chatcmpl-scripted-${String(calls)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: SCRIPTED_MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    });
  }

  return {
    start(): Promise<number> {
      return new Promise((resolve, reject) => {
        const s = createServer((req, res) => {
          handle(req, res).catch((err: unknown) => {
            opts.log.error({ err }, 'scripted model failed');
            if (!res.headersSent) refuse(res, 500, 'internal', 'scripted model failed');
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
