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

function codeOf(payload: unknown): string {
  const error = isObject(payload) ? payload['error'] : undefined;
  const code = isObject(error) ? error['code'] : undefined;
  return typeof code === 'string' ? code : 'unknown';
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
  for (const suite of suites) {
    const out = await importSuite(suite, deps);
    for (const s of suite.skipped) deps.log(`${suite.name}: left out ${s.id} (${s.reason})`);
    if (out.result === 'refused') {
      refused += 1;
      deps.log(`${out.name}: refused, ${String(out.status)} ${out.code}`);
    } else {
      deps.log(
        `${out.name}: ${out.result}, version ${String(out.version)}, ${String(suite.body.cases.length)} cases`,
      );
    }
  }
  return refused === 0 ? 0 : 1;
}
