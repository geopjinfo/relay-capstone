import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { TestCaseFile, type TestCase } from '@relay/contract';
import type { RelayClient, RequestBody } from '@relay/sdk';
import { ApiFailure, apiFailure, type ExitCode, EXIT } from './common.js';
import { stableJson } from './definition-json.js';
import { gitOutput, repoSettings } from './git-repo.js';
import { CASE_FOLDER_ID, caseFiles, readInside, TESTS_DIR } from './preview-command.js';

/** A case's name, as the api takes it: also its file name, so it can't leave the folder. */
const CASE_NAME = /^[A-Za-z0-9_-]{1,100}$/;

type CaseBody = RequestBody<'/workflows/{workflowId}/test-cases/{name}', 'put'>['case'];

/** The file as read is the case: the contract's schema only checks its shape first. */
const isCase = (value: unknown): value is CaseBody => TestCaseFile.safeParse(value).success;

/**
 * The folder holding `relay/tests/<workflowId>/<case>.json` (REQ-337): the repository root, as
 * `relay preview` reads it, else the working directory outside a Git checkout.
 */
export function testsRoot(cwd: string): string {
  const settings = repoSettings(cwd);
  if (settings !== null) return settings.root;
  const top = gitOutput(cwd, ['rev-parse', '--show-toplevel']);
  return top === null || top === '' ? cwd : top;
}

const shownDir = (id: string): string => `${TESTS_DIR}${sep}${id}`;

/** The server's saved cases, null where it serves none (graded, or an older api). */
async function serverCases(
  client: RelayClient,
  workflowId: string,
): Promise<readonly TestCase[] | null> {
  const res = await client.GET('/workflows/{workflowId}/test-cases', {
    params: { path: { workflowId } },
  });
  // The workflow was just read, so a 404 is the route itself missing.
  if (res.response.status === 404) return null;
  if (res.data === undefined) throw apiFailure(res.response.status, res.error);
  return [...res.data.test_cases].sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The cases, or the failure named on err: the workflow itself was already written or deployed. */
async function readCases(
  client: RelayClient,
  err: (line: string) => void,
  workflowId: string,
): Promise<readonly TestCase[] | null | 'failed'> {
  try {
    return await serverCases(client, workflowId);
  } catch (e) {
    if (!(e instanceof ApiFailure)) throw e;
    for (const line of e.lines) err(`test cases of ${workflowId}: ${line}`);
    return 'failed';
  }
}

/** True when `path` is missing or a regular file: a link or folder there is never written through. */
function writable(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return true;
    throw e;
  }
}

/**
 * `relay pull` (REQ-337, D-1657): each saved case into `relay/tests/<workflowId>/<name>.json` as
 * stable JSON. A local case the server doesn't have is left alone and named. The server's
 * answer is untrusted: a name that isn't a plain file name, or a target that is a link, is
 * named and skipped, and the folder must resolve inside the root.
 */
export async function pullCases(
  client: RelayClient,
  io: { readonly out: (line: string) => void; readonly err: (line: string) => void },
  workflowId: string,
  cwd: string,
): Promise<ExitCode> {
  const cases = await readCases(client, io.err, workflowId);
  if (cases === 'failed') return EXIT.failed;
  if (cases === null) return EXIT.ok;
  if (!CASE_FOLDER_ID.test(workflowId)) {
    if (cases.length === 0) return EXIT.ok;
    io.err(
      `test cases of ${workflowId} not pulled: a tests folder takes an id of 100 characters at most`,
    );
    return EXIT.failed;
  }
  const root = testsRoot(cwd);
  const dir = join(root, TESTS_DIR, workflowId);
  let failed = false;
  let written = 0;
  if (cases.length > 0) {
    mkdirSync(dir, { recursive: true });
    if (!realpathSync(dir).startsWith(`${realpathSync(root)}${sep}`)) {
      io.err(`test cases of ${workflowId} not written: ${shownDir(workflowId)} leads outside`);
      return EXIT.failed;
    }
  }
  for (const c of cases) {
    if (!CASE_NAME.test(c.name)) {
      io.err(`skipped a test case of ${workflowId}: ${JSON.stringify(c.name)} is not a plain name`);
      failed = true;
      continue;
    }
    const target = join(dir, `${c.name}.json`);
    if (!writable(target)) {
      io.err(`skipped ${join(shownDir(workflowId), `${c.name}.json`)}: not a regular file`);
      failed = true;
      continue;
    }
    writeFileSync(target, stableJson(c.case));
    written += 1;
  }
  if (written > 0) {
    io.out(`pulled ${String(written)} test case${written === 1 ? '' : 's'} to ${dir}`);
  }
  const onServer = new Set(cases.map((c) => `${c.name}.json`));
  for (const name of caseFiles(root, workflowId).filter((n) => !onServer.has(n))) {
    io.out(`kept ${name}: a local test case the server doesn't have`);
  }
  return failed ? EXIT.failed : EXIT.ok;
}

/** Case-named entries in the folder that aren't regular files: never read, but named. */
function notFiles(root: string, workflowId: string): string[] {
  try {
    return readdirSync(join(root, TESTS_DIR, workflowId), { withFileTypes: true })
      .filter((e) => !e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * `relay deploy` (REQ-337, D-1657): saves each local case that differs from the server's, after
 * the workflow deployed. Nothing is deleted on the server. A case that can't be read or saved is
 * named, and the exit is 1, though the workflow itself deployed.
 */
export async function deployCases(
  client: RelayClient,
  io: { readonly out: (line: string) => void; readonly err: (line: string) => void },
  workflowId: string,
  cwd: string,
): Promise<ExitCode> {
  const root = testsRoot(cwd);
  const names = caseFiles(root, workflowId);
  const links = CASE_FOLDER_ID.test(workflowId) ? notFiles(root, workflowId) : [];
  for (const name of links) {
    io.err(`skipped ${join(shownDir(workflowId), name)}: not a regular file`);
  }
  if (names.length === 0) return links.length > 0 ? EXIT.failed : EXIT.ok;
  const cases = await readCases(client, io.err, workflowId);
  if (cases === 'failed') return EXIT.failed;
  if (cases === null) {
    io.err(`test cases not saved: this server keeps none (production profile only)`);
    return links.length > 0 ? EXIT.failed : EXIT.ok;
  }
  const stored = new Map(cases.map((c) => [`${c.name}.json`, stableJson(c.case)]));
  let failed = links.length > 0;
  let saved = 0;
  for (const file of names) {
    const name = file.slice(0, -'.json'.length);
    const shown = join(shownDir(workflowId), file);
    if (!CASE_NAME.test(name)) {
      io.err(`skipped ${shown}: a case name is 1 to 100 letters, digits, _ or -`);
      failed = true;
      continue;
    }
    const read = readInside(root, join(TESTS_DIR, workflowId, file));
    if ('problem' in read) {
      io.err(`skipped ${shown}: ${read.problem}`);
      failed = true;
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(read.text);
    } catch {
      io.err(`skipped ${shown}: not valid JSON`);
      failed = true;
      continue;
    }
    if (!isCase(raw)) {
      const issue = TestCaseFile.safeParse(raw).error?.issues[0];
      io.err(`skipped ${shown}: ${issue?.path.join('.') ?? ''} ${issue?.message ?? 'invalid'}`);
      failed = true;
      continue;
    }
    if (stored.get(file) === stableJson(raw)) continue;
    const res = await client.PUT('/workflows/{workflowId}/test-cases/{name}', {
      params: { path: { workflowId, name } },
      body: { case: raw },
    });
    if (res.data === undefined) {
      for (const line of apiFailure(res.response.status, res.error).lines) {
        io.err(`test case ${name}: ${line}`);
      }
      failed = true;
      continue;
    }
    saved += 1;
  }
  if (saved > 0) io.out(`saved ${String(saved)} test case${saved === 1 ? '' : 's'}`);
  const local = new Set(names);
  for (const c of cases) {
    if (!local.has(`${c.name}.json`)) {
      io.out(`kept ${c.name}: on the server, not in ${shownDir(workflowId)}`);
    }
  }
  return failed ? EXIT.failed : EXIT.ok;
}
