import type { PlannedStep } from '../planner/plan-next-step.js';
import type {
  OperationMethod,
  OperationSource,
  PinnedOperation,
} from '../ports/operation-source.js';
export { READ_METHODS } from '../ports/operation-source.js';
import type { OutboundRequest, SideEffectClient } from '../ports/side-effect-client.js';
import { DatabaseFailureError } from '../lease.js';
import { signBody } from '../secrets/connection-header.js';
import { compileInputSchema } from '../schema/json-schema.js';
import type { StepErrorCode, StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { sendFailure, sentRecord } from './http-call.js';

/** The methods a call_operation step names, as it pins them (REQ-494). TRACE is never sent. */
export const CALL_OPERATION_METHODS = [
  'GET',
  'PUT',
  'POST',
  'DELETE',
  'OPTIONS',
  'HEAD',
  'PATCH',
] as const;

// Relay sets these itself; a spec or a step that names one would split or spoof the request.
const RESERVED_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'content-type',
  'transfer-encoding',
  'idempotency-key',
]);
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;

type Validate = Extract<ReturnType<typeof compileInputSchema>, { ok: true }>['validate'];
type Compiled = { readonly ok: true; readonly validate: Validate } | { readonly ok: false };

/** Looks up a stored check's compiled form. */
export interface CheckLookup {
  get(check: unknown): Compiled;
}

/**
 * Compiled checks by their JSON text. A recursive schema's check takes most of a second to
 * compile (issue #466), and the same pinned operation runs again and again; keying by content
 * means a deleted and re-imported integration can never reuse a stale entry.
 */
export class CheckCache implements CheckLookup {
  private readonly entries = new Map<string, Compiled>();

  constructor(private readonly size = 64) {}

  get(check: unknown): Compiled {
    const key = JSON.stringify(check);
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }
    const compiled = compileCheck(check);
    this.entries.set(key, compiled);
    if (this.entries.size > this.size) {
      const oldest = this.entries.keys().next();
      if (oldest.done !== true) this.entries.delete(oldest.value);
    }
    return compiled;
  }

  /**
   * These checks compiled now, held for one caller whatever this cache evicts later: publish
   * compiles before its transaction, and other publishes may push its entries out meanwhile
   * (issue #538). A check outside the set falls back to the cache, so a caller that pinned too
   * little is only slower, never wrong.
   */
  pin(checks: readonly unknown[]): CheckLookup {
    const own = new Map<string, Compiled>();
    for (const check of checks) own.set(JSON.stringify(check), this.get(check));
    return { get: (check) => own.get(JSON.stringify(check)) ?? this.get(check) };
  }
}

// The grammar's root must be an object, so any check is wrapped, as the importer's compileCheck does.
function compileCheck(check: unknown): Compiled {
  if (typeof check !== 'object' || check === null || Array.isArray(check)) return { ok: false };
  const compiled = compileInputSchema({
    type: 'object',
    properties: { value: check },
    required: ['value'],
    additionalProperties: false,
  });
  return compiled.ok ? { ok: true, validate: compiled.validate } : { ok: false };
}

/** The first problem, without the wrapper's `/value` prefix; null when the value passes. */
function problemOf(validate: Validate, value: unknown): string | null {
  if (validate({ value })) return null;
  const first = validate.errors?.[0];
  if (first === undefined) return 'does not match';
  const at = first.instancePath.replace(/^\/value/, '');
  return `${at === '' ? 'the value' : at} ${first.message ?? 'does not match'}`;
}

type CheckedParams =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

/** `{path, query, header, body}` as the params check sees them, header names lowercased. */
export function checkedParams(input: Readonly<Record<string, unknown>>): CheckedParams {
  const value: Record<string, unknown> = {};
  for (const group of ['path', 'query', 'header', 'body'] as const) {
    if (input[group] !== undefined) value[group] = input[group];
  }
  // Header names are case-insensitive and the importer keeps them lowercased.
  const header = value['header'];
  if (isObject(header)) {
    const lowered = Object.fromEntries(
      Object.entries(header).map(([name, v]) => [name.toLowerCase(), v]),
    );
    if (Object.keys(lowered).length !== Object.keys(header).length) {
      return { ok: false, message: 'header names the same header twice' };
    }
    value['header'] = lowered;
  }
  return { ok: true, value };
}

/**
 * What a stored params check says of these values, or that the check itself won't compile.
 * Publish runs it on literal values (D-1517); the executor checks rendered ones.
 */
export function paramsProblem(
  checks: CheckLookup,
  paramsCheck: unknown,
  input: Readonly<Record<string, unknown>>,
): ParamsVerdict {
  const compiled = checks.get(paramsCheck);
  if (!compiled.ok) return { kind: 'uncompilable' };
  const checked = checkedParams(input);
  if (!checked.ok) return { kind: 'fails', message: checked.message };
  const problem = problemOf(compiled.validate, checked.value);
  return problem === null ? { kind: 'passes' } : { kind: 'fails', message: problem };
}

export type ParamsVerdict =
  | { readonly kind: 'passes' }
  | { readonly kind: 'fails'; readonly message: string }
  | { readonly kind: 'uncompilable' };

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isScalar = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function fail(code: StepErrorCode, message: string): Extract<StepResult, { kind: 'failed' }> {
  return { kind: 'failed', class: 'permanent', error: { code, message } };
}

/** The first server the worker can call: absolute http(s), no `{variable}`, query or fragment. */
function serverOf(op: PinnedOperation): URL | null {
  for (const raw of op.servers) {
    if (raw.includes('{')) continue;
    const url = URL.parse(raw);
    if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) continue;
    // Spec text: a query or fragment here would swallow the operation path appended after it.
    if (url.search !== '' || url.hash !== '') continue;
    return url;
  }
  return null;
}

/** The origin a pinned operation is sent to, which a connection in `auth` must allow (D-1516). */
export function operationOrigin(op: PinnedOperation): string | null {
  return serverOf(op)?.origin ?? null;
}

type Built =
  { readonly ok: true; readonly url: string } | { readonly ok: false; readonly message: string };

function buildUrl(op: PinnedOperation, server: URL, path: unknown, query: unknown): Built {
  const values = isObject(path) ? path : {};
  const missing: string[] = [];
  const filled = op.path.replace(/\{([^{}]+)\}/g, (_match, name: string) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    // A dot segment, even percent-encoded, is folded away by URL parsing: another resource.
    // An empty value would merge two segments: another resource, often a write.
    if (!isScalar(value) || value === '' || value === '.' || value === '..') {
      missing.push(name);
      return '';
    }
    return encodeURIComponent(String(value));
  });
  if (missing.length > 0) {
    return {
      ok: false,
      message: `path parameter ${missing[0] ?? ''} needs a string, number or boolean other than empty, . or ..`,
    };
  }
  const base = `${server.origin}${server.pathname.replace(/\/+$/, '')}`;
  const url = URL.parse(`${base}${filled.startsWith('/') ? '' : '/'}${filled}`);
  if (url === null) return { ok: false, message: 'the operation path does not make a URL' };
  if (isObject(query)) {
    for (const [name, value] of Object.entries(query)) {
      // OpenAPI's default for a list is form style, exploded: one name=value per item.
      const items: readonly unknown[] = Array.isArray(value) ? value : [value];
      for (const item of items) {
        if (!isScalar(item)) {
          return {
            ok: false,
            message: `query parameter ${name} must be a string, number, boolean or a list of them`,
          };
        }
        url.searchParams.append(name, String(item));
      }
    }
  }
  return { ok: true, url: url.href };
}

type Headers =
  | { readonly ok: true; readonly headers: Record<string, string> }
  | { readonly ok: false; readonly message: string };

/** The spec's header params, then the credentials the worker opened for `auth`, which win. */
function buildHeaders(header: unknown, auth: unknown, signed: string | null): Headers {
  const headers: Record<string, string> = {};
  for (const [group, values] of [
    ['header', header],
    ['auth', auth],
  ] as const) {
    if (values === undefined) continue;
    if (!isObject(values)) return { ok: false, message: `${group} must be an object` };
    const seen = new Set<string>();
    for (const [raw, value] of Object.entries(values)) {
      const name = raw.toLowerCase();
      if (!HEADER_NAME.test(name) || RESERVED_HEADERS.has(name)) {
        return { ok: false, message: `${group} can't set the ${raw.slice(0, 60)} header` };
      }
      if (seen.has(name)) return { ok: false, message: `${group} names ${name} twice` };
      seen.add(name);
      // The hmac connection's header holds its reference until the body is signed into it.
      if (group === 'auth' && name === signed) continue;
      // A credential is a string once the worker opened it; anything else never resolved.
      if (group === 'auth' ? typeof value !== 'string' : !isScalar(value)) {
        return {
          ok: false,
          message:
            group === 'auth'
              ? `auth header ${name} has no credential`
              : `header ${name} must be a string, number or boolean`,
        };
      }
      headers[name] = String(value);
    }
  }
  return { ok: true, headers };
}

/**
 * Runs one operation of an imported integration, pinned by version (REQ-494, D-1514). The rendered
 * `{path, query, header, body}` must pass the operation's params check before anything is sent,
 * and a 2xx body its output check after; both fail the step for good. The output is {status, body}.
 */
export function callOperationExecutor(deps: {
  readonly client: SideEffectClient;
  readonly operations: OperationSource;
  readonly checks?: CheckCache;
}): NodeExecutor {
  const checks = deps.checks ?? new CheckCache();
  return {
    type: 'call_operation',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const { integration, version, operation, method } = step.input;
      if (
        typeof integration !== 'string' ||
        typeof operation !== 'string' ||
        typeof version !== 'number' ||
        !Number.isSafeInteger(version) ||
        version < 1
      ) {
        return fail('invalid_params', 'integration, version and operation name no operation');
      }
      const label = `${integration} v${String(version)} ${operation}`;
      if (ctx.workspaceId === undefined) {
        return fail('operation_unavailable', `${label}: the run has no workspace to read it from`);
      }
      let op: PinnedOperation | null;
      try {
        op = await deps.operations.get(
          { workspaceId: ctx.workspaceId, integration, version, operation },
          ctx.signal,
        );
      } catch (err) {
        // A database failure goes up: the worker hands the lease back and retries the run (SAD 9g).
        if (err instanceof DatabaseFailureError) throw err;
        const detail = err instanceof Error ? err.message : String(err);
        return fail('operation_unavailable', `${label} could not be read: ${detail}`);
      }
      if (op === null) return fail('operation_unavailable', `${label} is not imported`);
      if (!isSendable(op.method) || op.method !== method) {
        return fail(
          'operation_unavailable',
          `${label} is ${op.method}, and the step pinned ${String(method)}`,
        );
      }
      const params = checks.get(op.paramsCheck);
      const output = checks.get(op.outputCheck);
      if (!params.ok || !output.ok) {
        return fail('operation_unavailable', `${label}: its stored checks can't be compiled`);
      }
      const checked = checkedParams(step.input);
      if (!checked.ok) return fail('invalid_params', `${label}: ${checked.message}`);
      const value = checked.value;
      const problem = problemOf(params.validate, value);
      if (problem !== null) return fail('invalid_params', `${label}: ${problem}`);
      const server = serverOf(op);
      if (server === null) {
        return fail('invalid_url', `${label}: the spec names no absolute http or https server`);
      }
      const built = buildUrl(op, server, value['path'], value['query']);
      if (!built.ok) return fail('invalid_params', `${label}: ${built.message}`);
      const signed = ctx.signing?.header.toLowerCase() ?? null;
      const headers = buildHeaders(value['header'], step.input['auth'], signed);
      if (!headers.ok) return fail('invalid_params', `${label}: ${headers.message}`);
      const body = value['body'];
      if (body !== undefined && (op.method === 'GET' || op.method === 'HEAD')) {
        return fail('invalid_params', `${label}: a ${op.method} request sends no body`);
      }
      let payload: Pick<OutboundRequest, 'body' | 'rawBody'> = body === undefined ? {} : { body };
      const signing = ctx.signing;
      if (signing !== undefined) {
        // An hmac connection in auth signs the bytes that go out, as http_request does (REQ-465).
        const raw = body === undefined ? '' : JSON.stringify(body);
        headers.headers[signing.header.toLowerCase()] = await signBody(
          raw,
          signing.key,
          signing.algorithm,
          signing.encoding,
        );
        payload = body === undefined ? {} : { rawBody: raw };
      }
      const request: OutboundRequest = {
        method: op.method,
        url: built.url,
        headers: headers.headers,
        ...payload,
        ...(step.idempotencyKey !== null ? { idempotencyKey: step.idempotencyKey } : {}),
      };
      try {
        const response = await deps.client.send(request, ctx.signal);
        // No body (a 204, a HEAD) has nothing to check; the spec's schema is for the JSON one.
        const empty = response.body === null || response.body === '';
        const mismatch = empty ? null : problemOf(output.validate, response.body);
        if (mismatch !== null) {
          return {
            ...fail('output_mismatch', `${label} answered ${String(response.status)}: ${mismatch}`),
            attempts: [sentRecord(response, 'output_mismatch')],
          };
        }
        return {
          kind: 'succeeded',
          output: { status: response.status, body: response.body },
          next: nextOf(step),
          attempts: [sentRecord(response)],
        };
      } catch (err) {
        return sendFailure(err);
      }
    },
  };
}

const SENDABLE: ReadonlySet<string> = new Set(CALL_OPERATION_METHODS);

function isSendable(method: OperationMethod): method is OutboundRequest['method'] {
  return SENDABLE.has(method);
}
