import { join, relative, sep } from 'node:path';
import type { RelayClient } from '@relay/sdk';
import { GIT_PULL_REQUEST_MAX, GIT_PULL_REQUEST_PATTERN } from '@relay/contract';
import { EXIT, UsageError, type ExitCode } from './common.js';
import { GitHub, mergedPullRequest, type Fetch, type GitHubEnv } from './github-api.js';
import { gitDeployOf, gitOutput, repoSettings } from './git-repo.js';
import { deploy, type FileIo } from './workflow-commands.js';

/** What `git push` reports as the commit before a branch existed. */
const NO_COMMIT = /^0+$/;

export interface DeployChangedOptions {
  /**
   * The commit the push started from (`github.event.before`); undefined, or all zeros (a new
   * branch), deploys every file, and an unchanged one is only reported unchanged.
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
 * `relay deploy-changed [--base <commit> | --all]` (REQ-506): after a merge, deploys every workflow
 * file the push added or changed (or every file), each as a Git deploy that names the commit (and the pull request, when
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
  for (const change of found) {
    if (change.deleted) {
      io.out(
        `${JSON.stringify(change.path)} was deleted; its workflow stays as it is (archive it by hand)`,
      );
      continue;
    }
    const file = join(root, change.path);
    try {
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
    io.err(`relay: ${String(failed)} of ${String(found.length)} workflow files failed to deploy`);
    return EXIT.failed;
  }
  return EXIT.ok;
}
