import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { TestCaseFile, type TestCase } from '@relay/contract';
import type { RelayClient, RequestBody } from '@relay/sdk';
import { apiFailure, type ExitCode, EXIT } from './common.js';
import { stableJson } from './definition-json.js';
import { repoSettings } from './git-repo.js';
import { caseFiles, readInside, TESTS_DIR } from './preview-command.js';

/**
 * The folder holding `<workflowId>/<case>.json` (REQ-337): next to the repository's workflows
 * when it has a relay config, else `relay/tests` under the cwd, as `relay/workflows` is.
 */
export function testsRoot(cwd: string): string {
  const settings = repoSettings(cwd);
  return settings === null ? cwd : settings.root;
}

/** The server's saved cases, or null where it serves none (graded, or an older api). */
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
  return res.data.test_cases;
}

/**
 * `relay pull` (REQ-337, D-1657): each saved case into `relay/tests/<workflowId>/<name>.json` as
 * stable JSON. A local case the server doesn't have is left alone and named.
 */
export async function pullCases(
  client: RelayClient,
  out: (line: string) => void,
  workflowId: string,
  cwd: string,
): Promise<void> {
  const cases = await serverCases(client, workflowId);
  if (cases === null) return;
  const root = testsRoot(cwd);
  const dir = join(root, TESTS_DIR, workflowId);
  if (cases.length > 0) mkdirSync(dir, { recursive: true });
  for (const c of cases) writeFileSync(join(dir, `${c.name}.json`), stableJson(c.case));
  const onServer = new Set(cases.map((c) => `${c.name}.json`));
  const localOnly = caseFiles(root, workflowId).filter((n) => !onServer.has(n));
  if (cases.length > 0) {
    out(`pulled ${String(cases.length)} test case${cases.length === 1 ? '' : 's'} to ${dir}`);
  }
  for (const name of localOnly) out(`kept ${name}: a local test case the server doesn't have`);
}

const CASE_NAME = /^[A-Za-z0-9_-]{1,100}$/;

type CaseBody = RequestBody<'/workflows/{workflowId}/test-cases/{name}', 'put'>['case'];

/** The file as read is the case: the contract's schema only checks its shape first. */
const isCase = (value: unknown): value is CaseBody => TestCaseFile.safeParse(value).success;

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
  if (names.length === 0) return EXIT.ok;
  const cases = await serverCases(client, workflowId);
  if (cases === null) {
    io.err(`test cases not saved: this server keeps none (production profile only)`);
    return EXIT.ok;
  }
  const stored = new Map(cases.map((c) => [`${c.name}.json`, stableJson(c.case)]));
  let failed = false;
  let saved = 0;
  for (const file of names) {
    const name = file.slice(0, -'.json'.length);
    const shown = relative(cwd, resolve(root, TESTS_DIR, workflowId, file));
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
    if (!local.has(`${c.name}.json`)) io.out(`kept ${c.name}: on the server, not in ${TESTS_DIR}`);
  }
  return failed ? EXIT.failed : EXIT.ok;
}
