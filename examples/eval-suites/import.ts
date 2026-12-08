import { exampleSuites, type ExampleSuite } from './suites.js';

// Saves the example eval suites (REQ-500) into a workspace through the api, the same way any
// client would: read the newest version, then save with it as `expectedVersion`. A suite equal
// to the newest version is answered 200 by the api and changes nothing.

export interface ImportDeps {
  readonly fetch: typeof fetch;
  readonly api: string;
  /** An api key with `workflows:write` (and `workflows:read`). */
  readonly key: string;
  readonly log: (line: string) => void;
}

export type ImportOutcome =
  | { readonly name: string; readonly result: 'saved' | 'unchanged'; readonly version: number }
  | {
      readonly name: string;
      readonly result: 'refused';
      readonly status: number;
      readonly code: string;
    };

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

async function body(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

// Error codes are snake_case; anything else from the server is not echoed to the terminal.
function codeOf(payload: unknown): string {
  const error = isObject(payload) ? payload['error'] : undefined;
  const code = isObject(error) ? error['code'] : undefined;
  return typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code) ? code : 'unknown';
}

/** One suite: the newest version's number (0 when there is none), then the save. */
export async function importSuite(suite: ExampleSuite, deps: ImportDeps): Promise<ImportOutcome> {
  const url = `${deps.api.replace(/\/+$/, '')}/ai/eval-suites/${encodeURIComponent(suite.name)}`;
  const headers = { authorization: `Bearer ${deps.key}`, 'content-type': 'application/json' };
  const current = await deps.fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  let expectedVersion = 0;
  if (current.ok) {
    const read = await body(current);
    const version = isObject(read) ? read['version'] : undefined;
    if (typeof version !== 'number') throw new Error(`${url} answered without a version`);
    expectedVersion = version;
  } else if (current.status !== 404) {
    return {
      name: suite.name,
      result: 'refused',
      status: current.status,
      code: codeOf(await body(current)),
    };
  }
  const saved = await deps.fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expectedVersion, ...suite.body }),
    signal: AbortSignal.timeout(10_000),
  });
  const answer = await body(saved);
  if (!saved.ok) {
    return { name: suite.name, result: 'refused', status: saved.status, code: codeOf(answer) };
  }
  const version = isObject(answer) ? answer['version'] : undefined;
  if (typeof version !== 'number') throw new Error(`${url} saved without a version`);
  // 200 answers an equal save with the version it already was; 201 is a new one.
  return { name: suite.name, result: saved.status === 201 ? 'saved' : 'unchanged', version };
}

/** Every example suite; the exit code is 0 only when none was refused. */
export async function importAll(
  deps: ImportDeps,
  suites: readonly ExampleSuite[] = exampleSuites(),
): Promise<number> {
  let refused = 0;
  let failed = 0;
  for (const suite of suites) {
    for (const s of suite.skipped) deps.log(`${suite.name}: left out ${s.id} (${s.reason})`);
    let out: ImportOutcome;
    try {
      out = await importSuite(suite, deps);
    } catch (err) {
      // A timeout, a network error or an answer that isn't the api's: say so and go on.
      failed += 1;
      const name = err instanceof Error ? err.name : 'Error';
      deps.log(`${suite.name}: failed, ${name}: the api could not be reached or answered oddly`);
      continue;
    }
    if (out.result === 'refused') {
      refused += 1;
      const hint = out.status === 404 ? ' (is RELAY_EVAL_SUITES on for this api?)' : '';
      deps.log(`${out.name}: refused, ${String(out.status)} ${out.code}${hint}`);
    } else {
      deps.log(
        `${out.name}: ${out.result}, version ${String(out.version)}, ${String(suite.body.cases.length)} cases`,
      );
    }
  }
  return failed > 0 ? 3 : refused > 0 ? 1 : 0;
}

/**
 * The `pnpm eval:suites` command. Exit 0 done, 1 a suite was refused, 2 bad usage, 3 the api
 * couldn't be reached. The key is never printed, even when it's malformed.
 */
export async function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: {
    readonly fetch: typeof fetch;
    readonly out: (line: string) => void;
    readonly err: (line: string) => void;
  },
  suites: () => readonly ExampleSuite[] = exampleSuites,
): Promise<number> {
  // pnpm passes the `--` that separates its own options through to the script.
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  if (args.length === 1 && args[0] === '--print') {
    io.out(JSON.stringify(suites(), null, 2));
    return 0;
  }
  const usage = 'usage: RELAY_API_KEY=<key> pnpm eval:suites -- --api <http(s) url> | --print';
  const [flag, api] = args;
  const key = env['RELAY_API_KEY'];
  if (args.length !== 2 || flag !== '--api' || api === undefined) {
    io.err(usage);
    return 2;
  }
  let url: URL;
  try {
    url = new URL(api);
  } catch {
    io.err(usage);
    return 2;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    io.err(usage);
    return 2;
  }
  // Printable ASCII only, so a key with a stray newline fails here, not in a header error that
  // would echo it.
  if (key === undefined || !/^[\x21-\x7e]{1,512}$/.test(key)) {
    io.err('RELAY_API_KEY is missing or holds whitespace or control characters');
    return 2;
  }
  return importAll({ fetch: io.fetch, api, key, log: io.out }, suites());
}
