import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { RelayClient } from '@relay/sdk';
import { GIT_PULL_REQUEST_MAX, GIT_PULL_REQUEST_PATTERN } from '@relay/contract';
import { ApiFailure, EXIT, UsageError, type ExitCode } from './common.js';
import { GitHub, mergedPullRequest, type Fetch, type GitHubEnv } from './github-api.js';
import { gitDeployOf, gitOutput, repoSettings } from './git-repo.js';
import { deploy, type FileIo } from './workflow-commands.js';

/** What `git push` reports as the commit before a branch existed. */
const NO_COMMIT = /^0+$/;

export interface DeployChangedOptions {
  /**
   * The commit the push started from (`github.event.before`); all zeros (a new branch) deploys
   * every file. Undefined: each file against the commit Relay last deployed it from.
   */
  readonly base: string | undefined;
  /** The branch being deployed, for the Git link when the checkout is detached. */
  readonly ref: string | undefined;
  readonly cwd: string;
  /** The pull request the caller named; wins over a lookup. */
  readonly pullRequest: string | undefined;
  /** Look up the merged pull request on GitHub when none was named (the Action's deploy mode). */
  readonly github: (GitHubEnv & { readonly repository: string }) | undefined;
  readonly fetch: Fetch;
}

/** A change to one top-level workflow file between the push's two commits. */
interface Change {
  readonly path: string;
  readonly deleted: boolean;
}

/** Top-level `*.json` in the workflows folder: where `relay pull --all` writes. */
const topLevel = (dirRel: string) => (path: string) =>
  path.endsWith('.json') &&
  path.startsWith(`${dirRel}/`) &&
  !path.slice(dirRel.length + 1).includes('/');

function changes(root: string, base: string | undefined, dirRel: string): readonly Change[] {
  if (base === undefined || NO_COMMIT.test(base)) {
    const all = gitOutput(root, ['ls-files', '-z', '--', dirRel]);
    if (all === null) throw new UsageError(`git ls-files failed in ${root}`);
    return all
      .split('\0')
      .filter(topLevel(dirRel))
      .map((path) => ({ path, deleted: false }));
  }
  const raw = gitOutput(root, [
    'diff',
    '--no-renames',
    '--name-status',
    '-z',
    base,
    'HEAD',
    '--',
    dirRel,
  ]);
  if (raw === null) throw new UsageError(`git diff ${base} HEAD failed in ${root}`);
  const parts = raw.split('\0').filter((p) => p !== '');
  const out: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const path = parts[i + 1] ?? '';
    if (topLevel(dirRel)(path)) out.push({ path, deleted: parts[i] === 'D' });
  }
  return out;
}

/** The workflow id a definition file names, or null when it names none (deploy reports why). */
function idOf(file: string): string | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const id = typeof raw === 'object' && raw !== null && 'id' in raw ? raw.id : null;
    return typeof id === 'string' && id !== '' ? id : null;
  } catch {
    return null;
  }
}

const isAncestor = (root: string, a: string, b: string): boolean =>
  gitOutput(root, ['merge-base', '--is-ancestor', a, b]) !== null;

/**
 * Whether a file needs deploying, judged against the commit Relay last deployed it from (its Git
 * link), not against what serves: a version someone rolled back to stays until the file changes,
 * and a re-run of an older push never overwrites a newer one. A reason means skip.
 */
async function skipReason(
  client: RelayClient,
  root: string,
  path: string,
  head: string,
): Promise<string | null> {
  const id = idOf(join(root, path));
  if (id === null) return null;
  const res = await client.GET('/workflows/{workflowId}/git-source', {
    params: { path: { workflowId: id } },
  });
  // Unknown workflow or links off: the deploy itself sorts it out. Any other failure fails the
  // file, since deploying blind could undo a rollback.
  if (res.data === undefined) {
    if (res.response.status === 404) return null;
    throw new ApiFailure([`reading the Git link of ${id} answered ${String(res.response.status)}`]);
  }
  const link = res.data.git;
  if (link === null) return null;
  if (link.path !== path) return null;
  const linked = link.commit;
  if (linked === head) return `already deployed from ${head.slice(0, 12)}`;
  if (gitOutput(root, ['cat-file', '-e', `${linked}^{commit}`]) === null) return null;
  if (isAncestor(root, head, linked)) {
    return `Relay already has it from ${linked.slice(0, 12)}, newer than ${head.slice(0, 12)}`;
  }
  if (!isAncestor(root, linked, head)) return null;
  const diff = gitOutput(root, ['diff', '--name-only', linked, head, '--', path]);
  return diff === '' ? `unchanged since ${linked.slice(0, 12)}` : null;
}

/** The merged pull request's link, or none; a failed lookup costs the link, never the deploy. */
async function lookUp(
  io: FileIo,
  opts: DeployChangedOptions,
  head: string,
): Promise<string | undefined> {
  if (opts.github === undefined) return undefined;
  try {
    const url = await mergedPullRequest(
      new GitHub(opts.github, opts.fetch),
      opts.github.repository,
      head,
    );
    if (url === null) return undefined;
    // The api would drop a link outside this pattern anyway; say so here instead.
    if (url.length > GIT_PULL_REQUEST_MAX || !GIT_PULL_REQUEST_PATTERN.test(url)) {
      io.err(
        `relay: GitHub's pull request link ${JSON.stringify(url)} isn't a plain https link; deploying without it`,
      );
      return undefined;
    }
    return url;
  } catch (err) {
    io.err(
      `relay: couldn't find the merged pull request (${err instanceof Error ? err.message : String(err)}); deploying without its link`,
    );
    return undefined;
  }
}

/**
 * `relay deploy-changed [--base <commit>]` (REQ-506): after a merge, deploys every workflow file
 * the push added or changed, or with no base each file changed since Relay last deployed it, each as a Git deploy that names the commit (and the pull request, when
 * the writer carries it). A deleted file is listed, never archived: retiring a workflow that may
 * still have runs is a person's call. Every file is tried; the exit code is 1 if any failed.
 */
export async function deployChanged(
  writer: (commit: string, pullRequest: string | undefined) => RelayClient,
  io: FileIo,
  opts: DeployChangedOptions,
): Promise<ExitCode> {
  if (opts.base !== undefined && (opts.base === '' || opts.base.startsWith('-'))) {
    throw new UsageError('--base must name a commit, such as github.event.before');
  }
  const settings = repoSettings(opts.cwd);
  if (settings === null) {
    throw new UsageError('deploy-changed runs in a Git checkout with relay/relay.config.json');
  }
  const { root } = settings;
  if (opts.base !== undefined && !NO_COMMIT.test(opts.base)) {
    const commit = gitOutput(root, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${opts.base}^{commit}`,
    ]);
    if (commit === null || commit === '') {
      throw new UsageError(`${opts.base} is not a commit in ${root}; check out with full history`);
    }
  }
  // Judging files by their linked commits needs those commits; a shallow clone would deploy
  // everything against what serves, undoing rollbacks without a word.
  if (
    opts.base === undefined &&
    gitOutput(root, ['rev-parse', '--is-shallow-repository']) !== 'false'
  ) {
    throw new UsageError(
      `${root} is a shallow clone; check out with full history (fetch-depth: 0)`,
    );
  }
  const dirRel = relative(root, settings.workflowsDir).split(sep).join('/');
  const found = changes(root, opts.base, dirRel);
  if (found.length === 0) {
    io.out('no workflow files changed');
    return EXIT.ok;
  }
  const head = gitOutput(root, ['rev-parse', 'HEAD']);
  if (head === null || head === '') throw new UsageError(`${root} has no commit`);
  const pullRequest = opts.pullRequest ?? (await lookUp(io, opts, head));
  io.out(
    pullRequest === undefined
      ? `deploying ${head.slice(0, 12)} with no pull request link`
      : `deploying ${head.slice(0, 12)} from ${JSON.stringify(pullRequest)}`,
  );
  let failed = 0;
  let tried = 0;
  const seen = new Map<string, string>();
  for (const change of found) {
    if (change.deleted) {
      io.out(
        `${JSON.stringify(change.path)} was deleted; its workflow stays as it is (archive it by hand)`,
      );
      continue;
    }
    const file = join(root, change.path);
    tried += 1;
    try {
      // Two files with one id would take turns being the workflow; refuse the second.
      const id = idOf(file);
      const first = id === null ? undefined : seen.get(id);
      if (first !== undefined) {
        throw new UsageError(`its id ${JSON.stringify(id)} is also in ${JSON.stringify(first)}`);
      }
      if (id !== null) seen.set(id, change.path);
      if (opts.base === undefined) {
        const reason = await skipReason(writer(head, undefined), root, change.path, head);
        if (reason !== null) {
          io.out(`skipped ${JSON.stringify(change.path)}: ${reason}`);
          tried -= 1;
          continue;
        }
      }
      const git = gitDeployOf(file, opts.ref);
      if (git === null) throw new UsageError(`${change.path} is not in a configured repository`);
      const code = await deploy(writer(git.commit, pullRequest), io, file, false, git);
      if (code !== EXIT.ok) failed += 1;
    } catch (err) {
      // One bad file must not stop the others from deploying; the log names it.
      failed += 1;
      io.err(
        `relay: ${JSON.stringify(change.path)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (failed > 0) {
    io.err(`relay: ${String(failed)} of ${String(tried)} workflow files failed to deploy`);
    return EXIT.failed;
  }
  return EXIT.ok;
}
