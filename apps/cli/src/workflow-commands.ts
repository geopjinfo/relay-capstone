import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { CREDENTIAL_HEADER, REDACTED } from '@relay/contract';
import { createRelayClient, type RelayClient } from '@relay/sdk';
import {
  ApiFailure,
  apiFailure,
  EXIT,
  isDefinition,
  jsonObject,
  printShapeIssues,
  printValidation,
  UsageError,
  type DefinitionBody,
  type ExitCode,
} from './common.js';
import type { CliConfig, SavedLogin } from './config.js';
import { diffLines, redactLocal, stableJson } from './definition-json.js';
import { repoSettings, type GitDeploy } from './git-repo.js';
import { deployCases, pullCases } from './test-case-sync.js';

/** What the server runs for a workflow, as `pull`, `diff` and `deploy` read it (REQ-502). */
type Remote =
  | { readonly kind: 'missing'; readonly failure: Error }
  | { readonly kind: 'draft'; readonly definition: unknown; readonly stored: unknown }
  | {
      readonly kind: 'serving';
      /** The stored draft, which `pull --draft` takes. */
      readonly stored: unknown;
      /** Null where the profile has no version routes (graded). */
      readonly version: number | null;
      readonly definition: unknown;
      readonly draftChanged: boolean;
    };

export async function remoteOf(client: RelayClient, workflowId: string): Promise<Remote> {
  const path = { workflowId };
  const wf = await client.GET('/workflows/{workflowId}', { params: { path } });
  if (wf.data === undefined) {
    const failure = apiFailure(wf.response.status, wf.error);
    if (wf.response.status === 404) return { kind: 'missing', failure };
    throw failure;
  }
  const stored = wf.data.definition;
  const list = await client.GET('/workflows/{workflowId}/versions', {
    params: { path, query: { limit: '1' } },
  });
  // The workflow exists, so a 404 here is the route itself missing: graded has no versions.
  if (list.response.status === 404) {
    return wf.data.status === 'published'
      ? { kind: 'serving', version: null, definition: stored, stored, draftChanged: false }
      : { kind: 'draft', definition: stored, stored };
  }
  if (list.data === undefined) throw apiFailure(list.response.status, list.error);
  const version = list.data.published_version;
  if (version === null) return { kind: 'draft', definition: stored, stored };
  const one = await client.GET('/workflows/{workflowId}/versions/{version}', {
    params: { path: { workflowId, version: String(version) } },
  });
  if (one.data === undefined) throw apiFailure(one.response.status, one.error);
  return {
    kind: 'serving',
    version,
    definition: one.data.definition,
    stored,
    draftChanged: list.data.draft_changed,
  };
}

const versionText = (version: number | null): string =>
  version === null ? '' : ` version ${String(version)}`;

async function definitionFile(file: string): Promise<Record<string, unknown>> {
  return jsonObject(await readFile(file, 'utf8'), file);
}

/**
 * What the file sets in clear that a restore without versions keeps (#257): the trigger secret and
 * any credential header on a node, since the server fills only `[Redacted]` values from the row.
 */
function realSecrets(definition: DefinitionBody): string[] {
  const found: string[] = [];
  if (definition.trigger.secret !== undefined && definition.trigger.secret !== REDACTED) {
    found.push('its trigger secret is');
  }
  for (const node of definition.nodes) {
    const params: unknown = node.params;
    if (typeof params !== 'object' || params === null || !('headers' in params)) continue;
    const { headers } = params;
    if (typeof headers !== 'object' || headers === null) continue;
    for (const [name, value] of Object.entries(headers)) {
      if (CREDENTIAL_HEADER.test(name) && typeof value === 'string' && value !== REDACTED) {
        found.push(`node ${node.id}'s ${name} header is`);
      }
    }
  }
  return found;
}

const PLAIN_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface FileIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly config: CliConfig;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly readStdin?: () => Promise<string>;
  readonly cwd?: string;
}

export async function login(io: FileIo, url: string): Promise<ExitCode> {
  if (!/^https?:\/\//.test(url) || !URL.canParse(url)) {
    throw new UsageError('--url must be an http or https url');
  }
  if (io.readStdin === undefined) throw new UsageError('pipe the token in on standard input');
  const token = (await io.readStdin()).trim();
  if (token === '') throw new UsageError('pipe the token in on standard input');
  const client = createRelayClient({
    baseUrl: url,
    token,
    ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
  });
  const res = await client
    .GET('/workflows', { params: { query: { limit: '1' } } })
    .catch((err: unknown) => {
      if (!(err instanceof TypeError)) throw err;
      throw new ApiFailure([`relay: can't reach ${url}: ${err.message}`]);
    });
  if (res.data === undefined) throw apiFailure(res.response.status, res.error);
  const saved: SavedLogin = { url, token };
  const dir = dirname(io.config.loginFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  // A fresh 0600 file renamed over the old one, so the token never sits in a looser file.
  const fresh = `${io.config.loginFile}.${String(process.pid)}.tmp`;
  rmSync(fresh, { force: true });
  writeFileSync(fresh, `${JSON.stringify(saved)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    renameSync(fresh, io.config.loginFile);
  } catch (err) {
    rmSync(fresh, { force: true });
    if (!(err instanceof Error)) throw err;
    throw new UsageError(`can't write ${io.config.loginFile}; remove it by hand (${err.message})`);
  }
  io.out(`logged in to ${url}`);
  return EXIT.ok;
}

export function logout(io: FileIo): ExitCode {
  try {
    rmSync(io.config.loginFile);
    io.out(`logged out; removed ${io.config.loginFile}`);
  } catch (err) {
    if (!(err instanceof Error && 'code' in err)) throw err;
    if (err.code !== 'ENOENT') {
      throw new UsageError(
        `can't remove ${io.config.loginFile}; remove it by hand (${err.message})`,
      );
    }
    io.out('not logged in');
  }
  return EXIT.ok;
}

export async function pull(
  client: RelayClient,
  io: FileIo,
  workflowId: string,
  opts: { readonly out: string | undefined; readonly draft: boolean },
): Promise<ExitCode> {
  if (opts.out === undefined && !PLAIN_ID.test(workflowId)) {
    throw new UsageError(`${workflowId} needs --out <file>`);
  }
  const remote = await remoteOf(client, workflowId);
  if (remote.kind === 'missing') throw remote.failure;
  if (!opts.draft && remote.kind === 'draft') {
    io.err(`${workflowId} has no serving version; pull --draft takes the stored draft`);
    return EXIT.failed;
  }
  const definition = opts.draft ? remote.stored : remote.definition;
  const version = !opts.draft && remote.kind === 'serving' ? remote.version : null;
  const cwd = io.cwd ?? process.cwd();
  const target =
    opts.out === undefined ? join(workflowsDir(cwd), `${workflowId}.json`) : resolve(cwd, opts.out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, stableJson(definition));
  io.out(`pulled ${workflowId}${versionText(version)} to ${target}`);
  // A file pulled elsewhere has no tests folder beside it.
  return opts.out === undefined ? pullCases(client, io, workflowId, cwd) : EXIT.ok;
}

/** The repository's workflows folder (REQ-504), else `relay/workflows` under the cwd. */
const workflowsDir = (cwd: string): string =>
  repoSettings(cwd)?.workflowsDir ?? resolve(cwd, 'relay', 'workflows');

/** Every workflow id the server has, following next_cursor (graded answers one list). */
export async function allWorkflowIds(client: RelayClient): Promise<string[]> {
  const ids: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const res = await client.GET('/workflows', {
      params: { query: { limit: '100', ...(cursor === undefined ? {} : { cursor }) } },
    });
    if (res.data === undefined) throw apiFailure(res.response.status, res.error);
    if (Array.isArray(res.data)) return res.data.map((w) => w.id);
    ids.push(...res.data.workflows.map((w) => w.id));
    const next = res.data.next_cursor;
    if (next === null) return ids;
    if (seen.has(next))
      throw new ApiFailure(['the api repeated a page cursor; nothing was pulled']);
    seen.add(next);
    cursor = next;
  }
}

/**
 * `relay pull --all` (REQ-504): every workflow's serving version (or draft with --draft) into the
 * repository's workflows folder, one stable JSON file each. A workflow it can't write is named
 * and skipped, and the exit is 1 so a script notices.
 */
export async function pullAll(
  client: RelayClient,
  io: FileIo,
  opts: { readonly draft: boolean },
): Promise<ExitCode> {
  const dir = workflowsDir(io.cwd ?? process.cwd());
  const ids = await allWorkflowIds(client);
  let pulled = 0;
  let skipped = 0;
  for (const id of ids) {
    if (!PLAIN_ID.test(id)) {
      io.err(`skipped ${id}: not a plain name; pull it with --out <file>`);
      skipped += 1;
      continue;
    }
    const remote = await remoteOf(client, id);
    if (remote.kind === 'missing') {
      io.err(`skipped ${id}: deleted while pulling`);
      skipped += 1;
      continue;
    }
    if (!opts.draft && remote.kind === 'draft') {
      io.err(`skipped ${id}: no serving version; pull --all --draft takes drafts`);
      skipped += 1;
      continue;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${id}.json`),
      stableJson(opts.draft ? remote.stored : remote.definition),
    );
    if ((await pullCases(client, io, id, io.cwd ?? process.cwd())) !== EXIT.ok) skipped += 1;
    pulled += 1;
  }
  io.out(`pulled ${String(pulled)} workflow${pulled === 1 ? '' : 's'} to ${dir}`);
  return skipped > 0 ? EXIT.failed : EXIT.ok;
}

/** Sets the Git link after a deploy (REQ-504); a server without the feature is told, not failed. */
async function linkGit(
  client: RelayClient,
  io: FileIo,
  workflowId: string,
  git: GitDeploy | null,
): Promise<void> {
  if (git === null) return;
  const res = await client.PUT('/workflows/{workflowId}/git-source', {
    params: { path: { workflowId } },
    body: git,
  });
  if (res.data !== undefined) {
    io.out(`linked ${workflowId} to ${git.path} at ${git.commit.slice(0, 12)} on ${git.ref}`);
    return;
  }
  // The workflow was just deployed, so a 404 is the route: the server keeps no Git links.
  if (res.response.status === 404) {
    io.out(`not linked: ${io.config.url} doesn't keep Git links (RELAY_GIT_WORKFLOWS is off)`);
    return;
  }
  throw apiFailure(res.response.status, res.error);
}

export async function diff(
  client: RelayClient,
  io: FileIo,
  file: string,
  exitCode: boolean,
): Promise<ExitCode> {
  const local = await definitionFile(file);
  if (!isDefinition(local)) {
    printShapeIssues(local, io.out);
    return EXIT.failed;
  }
  const remote = await remoteOf(client, local.id);
  if (remote.kind === 'missing') {
    io.out(`${local.id} is not on the server; deploy creates it`);
    return exitCode ? EXIT.changed : EXIT.ok;
  }
  io.out(
    remote.kind === 'draft'
      ? `comparing with the draft of ${local.id} (nothing serves)`
      : `comparing with ${local.id}${versionText(remote.version) || ' as published'}`,
  );
  const lines = diffLines(remote.definition, redactLocal(local));
  for (const line of lines) io.out(line);
  if (lines.length === 0) io.out('no changes');
  return exitCode && lines.length > 0 ? EXIT.changed : EXIT.ok;
}

/**
 * Without live edit, the update in `deploy` took the workflow out of service (D-024). If publish
 * then fails, put back the version that served: rollback where the profile has versions, else the
 * same update and publish with the served definition, whose `[Redacted]` values keep what's stored.
 */
async function restoreServing(
  client: RelayClient,
  before: Extract<Remote, { kind: 'serving' }>,
  workflowId: string,
  failure: ApiFailure,
  newSecrets: readonly string[],
): Promise<ApiFailure> {
  const path = { workflowId };
  const lines = [...failure.lines];
  const notServing = `${workflowId} is now a draft and nothing serves; fix the file and deploy again`;
  try {
    const now = await remoteOf(client, workflowId);
    if (now.kind === 'serving') return failure;
    if (before.version !== null) {
      const back = await client.POST('/workflows/{workflowId}/versions/{version}/rollback', {
        params: { path: { workflowId, version: String(before.version) } },
        body: null,
      });
      if (back.data === undefined) throw apiFailure(back.response.status, back.error);
    } else {
      if (!isDefinition(before.definition)) throw new ApiFailure(['served definition unreadable']);
      const put = await client.PUT('/workflows/{workflowId}', {
        params: { path },
        body: before.definition,
      });
      if (put.data === undefined) throw apiFailure(put.response.status, put.error);
      const again = await client.POST('/workflows/{workflowId}/publish', {
        params: { path },
        body: null,
      });
      if (again.data === undefined) throw apiFailure(again.response.status, again.error);
    }
    lines.push(`restored ${workflowId}${versionText(before.version)}, which served before`);
    if (before.version === null) {
      // Without versions the restore keeps what's stored now, which is the file's secrets.
      for (const what of newSecrets) {
        lines.push(`  ${what} the one in the file, not the one that served before`);
      }
    }
  } catch (err) {
    if (!(err instanceof ApiFailure || err instanceof TypeError)) throw err;
    lines.push(notServing);
  }
  return new ApiFailure(lines);
}

export async function deploy(
  client: RelayClient,
  io: FileIo,
  file: string,
  force: boolean,
  /** Set when the file is committed in a repository with a relay config (REQ-504). */
  git: GitDeploy | null = null,
): Promise<ExitCode> {
  return deployDefinition(client, io, await definitionFile(file), force, git);
}

/** `deploy` of a definition already read: a file's, or one from a bundle (REQ-380). */
export async function deployDefinition(
  client: RelayClient,
  io: FileIo,
  local: Record<string, unknown>,
  force: boolean,
  git: GitDeploy | null = null,
  /** A bundle carries no test cases, so an import leaves the folder's alone. */
  withCases = true,
): Promise<ExitCode> {
  const cases = (id: string): Promise<ExitCode> | ExitCode =>
    withCases ? deployCases(client, io, id, io.cwd ?? process.cwd()) : EXIT.ok;
  if (!isDefinition(local)) {
    printShapeIssues(local, io.out);
    return EXIT.failed;
  }
  const checked = await client.POST('/workflows/validate', { body: local });
  if (checked.data !== undefined && !checked.data.valid) {
    printValidation(checked.data, io.out);
    return EXIT.failed;
  }
  // Graded has no validate route; publish still checks before anything serves.
  if (checked.data === undefined && checked.response.status !== 404) {
    throw apiFailure(checked.response.status, checked.error);
  }
  const workflowId = local.id;
  const path = { workflowId };
  const remote = await remoteOf(client, workflowId);
  if (
    !force &&
    remote.kind === 'serving' &&
    !remote.draftChanged &&
    diffLines(remote.definition, redactLocal(local)).length === 0
  ) {
    io.out(`unchanged ${workflowId}${versionText(remote.version)}`);
    await linkGit(client, io, workflowId, git);
    return cases(workflowId);
  }
  const saved =
    remote.kind === 'missing'
      ? await client.POST('/workflows', { body: local })
      : await client.PUT('/workflows/{workflowId}', { params: { path }, body: local });
  if (saved.data === undefined) throw apiFailure(saved.response.status, saved.error);
  const published = await client
    .POST('/workflows/{workflowId}/publish', { params: { path }, body: null })
    .catch((err: unknown) => {
      // A dropped connection here is as bad as a refusal: the update may have unpublished it.
      if (!(err instanceof TypeError)) throw err;
      return new ApiFailure([`relay: can't reach ${io.config.url}: ${err.message}`]);
    });
  if (published instanceof ApiFailure || published.data === undefined) {
    const failure =
      published instanceof ApiFailure
        ? published
        : apiFailure(published.response.status, published.error);
    throw remote.kind === 'serving'
      ? await restoreServing(client, remote, workflowId, failure, realSecrets(local))
      : failure;
  }
  for (const w of published.data.warnings ?? []) io.out(`warning ${w.code}: ${w.message}`);
  const after = await remoteOf(client, workflowId);
  io.out(`deployed ${workflowId}${after.kind === 'serving' ? versionText(after.version) : ''}`);
  await linkGit(client, io, workflowId, git);
  return cases(workflowId);
}
