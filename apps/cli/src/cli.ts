import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { WorkflowDefinition } from '@relay/contract';
import { createRelayClient, type RelayClient, type RequestBody } from '@relay/sdk';
import type { DiscoveredWorkflow } from '@relay/contract';
import type { CliConfig } from './config.js';

/** Exit codes, stable for scripts and CI (REQ-228). */
export const EXIT = { ok: 0, failed: 1, usage: 2, timeout: 3 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export interface CliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly config: CliConfig;
  /** Replaces the global fetch, for tests. */
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export const USAGE = `Usage: relay <command> [options]

Commands:
  validate <file.json>            Check a definition with publish's validator; stores nothing
  publish <workflowId>            Publish the workflow's draft
  trigger <workflowId>            Start a manual run and print its id
      --input <json>              Trigger input (default {})
      --input-file <path>         Trigger input from a JSON file
      --idempotency-key <key>     Send Idempotency-Key (production profile)
      --tail                      Then follow the run until it ends
  discover [workflowId]           List published workflows and where to start each, or
                                  show one's usage: when to use it, its input and examples
  tail <runId>                    Follow a run until it ends
      --interval <ms>             Poll interval (default 1000)
      --timeout <s>               Give up after this long (default 600)

Environment: RELAY_URL (default http://localhost:8080), RELAY_TOKEN (demo token or API key).
Exit codes: 0 success, 1 refused, invalid or the run did not succeed, 2 usage, 3 tail timed out.`;

class UsageError extends Error {}

const TERMINAL: ReadonlySet<string> = new Set(['succeeded', 'failed', 'cancelled']);

/** `404 not_found: Workflow wf_x not found`, from the api's error body or the bare status. */
function describeError(status: number, error: unknown): string {
  if (typeof error === 'object' && error !== null && 'error' in error) {
    const inner: unknown = error.error;
    if (typeof inner === 'object' && inner !== null && 'code' in inner && 'message' in inner) {
      return `${String(status)} ${String(inner.code)}: ${String(inner.message)}`;
    }
  }
  return `HTTP ${String(status)}`;
}
function jsonObject(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UsageError(`${what} is not valid JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UsageError(`${what} must be a JSON object`);
  }
  return Object.fromEntries(Object.entries(value));
}

function positiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (!/^[0-9]{1,9}$/.test(raw) || Number(raw) < 1) {
    throw new UsageError(`--${name} must be a positive whole number`);
  }
  return Number(raw);
}

function one(positionals: readonly string[], what: string): string {
  const [value, extra] = positionals;
  if (value === undefined || extra !== undefined) throw new UsageError(`expected one ${what}`);
  return value;
}

type DefinitionBody = RequestBody<'/workflows/validate', 'post'>;

/** The file as read is the body: the contract's schema only checks its shape first. */
const isDefinition = (value: unknown): value is DefinitionBody =>
  WorkflowDefinition.safeParse(value).success;

async function validate(client: RelayClient, io: CliIo, file: string): Promise<ExitCode> {
  const definition = jsonObject(await readFile(file, 'utf8'), file);
  const parsed = WorkflowDefinition.safeParse(definition);
  if (!parsed.success || !isDefinition(definition)) {
    for (const issue of parsed.error?.issues ?? []) {
      io.out(`error invalid_request: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    }
    io.out('invalid');
    return EXIT.failed;
  }
  const res = await client.POST('/workflows/validate', { body: definition });
  if (res.data === undefined) {
    io.err(describeError(res.response.status, res.error));
    return EXIT.failed;
  }
  for (const e of res.data.errors) io.out(`error ${e.code}: ${e.message}`);
  for (const w of res.data.warnings) io.out(`warning ${w.code}: ${w.message}`);
  // Advice only (REQ-573): it never changes the verdict or the exit code.
  for (const l of res.data.lint) io.out(`lint ${l.code} ${l.path}: ${l.message}`);
  io.out(res.data.valid ? 'valid' : 'invalid');
  return res.data.valid ? EXIT.ok : EXIT.failed;
}

async function publish(client: RelayClient, io: CliIo, workflowId: string): Promise<ExitCode> {
  const res = await client.POST('/workflows/{workflowId}/publish', {
    params: { path: { workflowId } },
    body: null,
  });
  if (res.data === undefined) {
    io.err(describeError(res.response.status, res.error));
    if (typeof res.error === 'object' && 'error' in res.error) {
      for (const d of res.error.error.details ?? []) io.err(`  ${d.code}: ${d.message}`);
    }
    return EXIT.failed;
  }
  for (const w of res.data.warnings ?? []) io.out(`warning ${w.code}: ${w.message}`);
  io.out(`published ${res.data.id}`);
  return EXIT.ok;
}

async function tail(
  client: RelayClient,
  io: CliIo,
  runId: string,
  opts: { readonly intervalMs: number; readonly timeoutMs: number },
): Promise<ExitCode> {
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = io.now ?? Date.now;
  const deadline = now() + opts.timeoutMs;
  const shown = new Map<number, string>();
  let lastStatus = '';
  for (;;) {
    const res = await client.GET('/runs/{runId}', {
      params: { path: { runId }, query: { steps: 'summary' } },
    });
    if (res.data === undefined) {
      io.err(describeError(res.response.status, res.error));
      return EXIT.failed;
    }
    const run = res.data;
    for (const step of run.steps) {
      if (shown.get(step.step_seq) === step.status) continue;
      shown.set(step.step_seq, step.status);
      const why = step.error === null ? '' : ` ${step.error.code}`;
      io.out(`step ${String(step.step_seq)} ${step.node_id} (${step.type}) ${step.status}${why}`);
    }
    if (run.status !== lastStatus) {
      lastStatus = run.status;
      io.out(`run ${run.run_id} ${run.status}`);
    }
    if (TERMINAL.has(run.status)) {
      if (run.error !== null) io.err(`${run.error.code}: ${run.error.message}`);
      return run.status === 'succeeded' ? EXIT.ok : EXIT.failed;
    }
    if (now() >= deadline) {
      io.err(`run ${runId} still ${run.status} after the timeout`);
      return EXIT.timeout;
    }
    await sleep(opts.intervalMs);
  }
}

async function trigger(
  client: RelayClient,
  io: CliIo,
  workflowId: string,
  values: Readonly<Record<string, string | boolean | undefined>>,
): Promise<string | ExitCode> {
  const inline = values['input'];
  const file = values['input-file'];
  if (typeof inline === 'string' && typeof file === 'string') {
    throw new UsageError('give --input or --input-file, not both');
  }
  const input =
    typeof file === 'string'
      ? jsonObject(await readFile(file, 'utf8'), file)
      : typeof inline === 'string'
        ? jsonObject(inline, '--input')
        : {};
  const key = values['idempotency-key'];
  const res = await client.POST('/workflows/{workflowId}/trigger', {
    params: {
      path: { workflowId },
      ...(typeof key === 'string' ? { header: { 'idempotency-key': key } } : {}),
    },
    body: { input },
  });
  if (res.data === undefined) {
    io.err(describeError(res.response.status, res.error));
    return EXIT.failed;
  }
  const replayed = res.response.headers.get('idempotent-replayed') === 'true';
  io.out(`run ${res.data.run_id} ${res.data.status}${replayed ? ' (replayed)' : ''}`);
  return res.data.run_id;
}

type Json = Readonly<Record<string, unknown>>;

const isJson = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One page of `GET /catalog/workflows` (REQ-621), or the exit code after reporting its error. */
async function discoveryPage(
  client: RelayClient,
  io: CliIo,
  cursor: string | null,
): Promise<
  { readonly rows: readonly DiscoveredWorkflow[]; readonly next: string | null } | ExitCode
> {
  const res = await client.GET('/catalog/workflows', {
    params: { query: cursor === null ? {} : { cursor } },
  });
  if (res.data === undefined) {
    io.err(describeError(res.response.status, res.error));
    return EXIT.failed;
  }
  return { rows: res.data.workflows, next: res.data.next_cursor };
}

/** Every published workflow, following next_cursor to the last page. */
async function allPublished(
  client: RelayClient,
  io: CliIo,
): Promise<readonly DiscoveredWorkflow[] | ExitCode> {
  const rows: DiscoveredWorkflow[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await discoveryPage(client, io, cursor);
    if (typeof page === 'number') return page;
    rows.push(...page.rows);
    cursor = page.next;
    // A cursor the api already gave would page forever.
    if (cursor !== null && seen.has(cursor)) break;
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  return rows;
}

const startLine = (w: DiscoveredWorkflow): string =>
  w.trigger.path === null ? w.trigger.type : `${w.trigger.type} POST ${w.trigger.path}`;

const typeName = (schema: unknown): string => {
  if (!isJson(schema)) return 'any';
  const type = schema['type'];
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) return type.map(String).join('|');
  return 'any';
};

/** One line per top-level field of input_schema: name, type, required or optional, description. */
function inputLines(schema: Json): string[] {
  const props = isJson(schema['properties']) ? Object.entries(schema['properties']) : [];
  const required = new Set(Array.isArray(schema['required']) ? schema['required'].map(String) : []);
  const closed = schema['additionalProperties'] === false;
  if (props.length === 0) return [closed ? 'input: an empty object' : 'input: any object'];
  const nameWidth = Math.max(...props.map(([name]) => name.length));
  const typeWidth = Math.max(...props.map(([, s]) => typeName(s).length));
  return [
    closed ? 'input (no other fields):' : 'input:',
    ...props.map(([name, s]) => {
      const description = isJson(s) && typeof s['description'] === 'string' ? s['description'] : '';
      const need = required.has(name) ? 'required' : 'optional';
      return `  ${name.padEnd(nameWidth)}  ${typeName(s).padEnd(typeWidth)}  ${need}  ${description}`.trimEnd();
    }),
  ];
}

/** Collapses whitespace, so a multi-line paragraph prints on one line. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

async function discover(
  client: RelayClient,
  io: CliIo,
  workflowId: string | undefined,
): Promise<ExitCode> {
  const rows = await allPublished(client, io);
  if (typeof rows === 'number') return rows;
  if (workflowId === undefined) {
    for (const w of rows) {
      const flags = [
        ...(w.needs_approval ? ['[approval]'] : []),
        ...(w.side_effects.length > 0 ? [`[changes: ${w.side_effects.join(', ')}]`] : []),
      ];
      io.out([`${w.id} v${String(w.version)} ${startLine(w)}`, ...flags].join(' '));
      const first = w.usage?.when_to_use.split('\n')[0];
      io.out(`  ${first === undefined ? '(no usage block)' : oneLine(first)}`);
    }
    return EXIT.ok;
  }
  const w = rows.find((row) => row.id === workflowId);
  if (w === undefined) {
    io.err(`${workflowId} is not published`);
    return EXIT.failed;
  }
  io.out(`${w.id} v${String(w.version)}: ${w.name}`);
  io.out(
    w.trigger.path === null
      ? `start: on its schedule (${w.trigger.type})`
      : `start: POST ${w.trigger.path} (${w.trigger.type})`,
  );
  if (w.usage === null) {
    io.out('when to use: not declared (no usage block)');
  } else {
    io.out(`when to use: ${oneLine(w.usage.when_to_use)}`);
    for (const line of w.usage.input_schema === undefined
      ? ['input: not declared']
      : inputLines(w.usage.input_schema)) {
      io.out(line);
    }
    for (const ex of w.usage.examples ?? []) {
      io.out(`example ${ex.name}: ${JSON.stringify(ex.input)}`);
    }
    if (w.usage.returns !== undefined) io.out(`returns: ${oneLine(w.usage.returns)}`);
  }
  const changes = w.side_effects.length === 0 ? 'nothing outside Relay' : w.side_effects.join(', ');
  io.out(
    `approval: ${w.needs_approval ? 'yes' : 'no'}; changes: ${changes}; AI steps: ${String(w.ai_steps)}`,
  );
  return EXIT.ok;
}

/** Runs one command and returns its exit code; never calls process.exit (REQ-228). */
export async function runCli(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    io.out(USAGE);
    return command === undefined ? EXIT.usage : EXIT.ok;
  }
  const client = createRelayClient({
    baseUrl: io.config.url,
    ...(io.config.token === undefined ? {} : { token: io.config.token }),
    ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
  });
  try {
    const { values, positionals } = parseArgs({
      args: [...rest],
      allowPositionals: true,
      strict: true,
      options: {
        input: { type: 'string' },
        'input-file': { type: 'string' },
        'idempotency-key': { type: 'string' },
        tail: { type: 'boolean' },
        interval: { type: 'string' },
        timeout: { type: 'string' },
      },
    });
    const tailOpts = {
      intervalMs: positiveInt(values.interval, 1000, 'interval'),
      timeoutMs: positiveInt(values.timeout, 600, 'timeout') * 1000,
    };
    switch (command) {
      case 'validate':
        return await validate(client, io, one(positionals, 'definition file'));
      case 'publish':
        return await publish(client, io, one(positionals, 'workflow id'));
      case 'trigger': {
        const started = await trigger(client, io, one(positionals, 'workflow id'), values);
        if (typeof started !== 'string') return started;
        return values.tail === true ? await tail(client, io, started, tailOpts) : EXIT.ok;
      }
      case 'discover': {
        if (positionals.length > 1) throw new UsageError('expected at most one workflow id');
        return await discover(client, io, positionals[0]);
      }
      case 'tail':
        return await tail(client, io, one(positionals, 'run id'), tailOpts);
      default:
        throw new UsageError(`unknown command ${command}`);
    }
  } catch (err) {
    if (err instanceof UsageError || (err instanceof TypeError && 'code' in err)) {
      io.err(`relay: ${err.message}`);
      io.err('Run relay help for usage.');
      return EXIT.usage;
    }
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      io.err(`relay: ${err.message}`);
      return EXIT.usage;
    }
    if (err instanceof TypeError) {
      io.err(`relay: can't reach ${io.config.url}: ${err.message}`);
      return EXIT.failed;
    }
    throw err;
  }
}
