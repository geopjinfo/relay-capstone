import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { PutGitSourceRequest } from '@relay/contract';
import { z } from 'zod';
import { UsageError } from './common.js';

/** Where a repository says it keeps workflows (REQ-504): `relay/relay.config.json` at its root. */
export const REPO_CONFIG = join('relay', 'relay.config.json');
const DEFAULT_WORKFLOWS_DIR = 'relay/workflows';

const RepoConfig = z.strictObject({
  /** The repository as a browser opens it; the link the console shows is built from it. */
  repository: PutGitSourceRequest.shape.repository,
  /** Where `pull --all` writes, relative to the repository root. */
  workflows: PutGitSourceRequest.shape.path.optional(),
});

export interface RepoSettings {
  readonly root: string;
  readonly repository: string;
  readonly workflowsDir: string;
}

/** What a Git deploy sends: the link and the commit header's value. */
export type GitDeploy = PutGitSourceRequest;

// A repository's own config can name programs git runs on status (core.fsmonitor); the CLI may
// be pointed at a checkout someone else made, so those are off. No shell either way.
const SAFE = [
  '-c',
  'core.quotePath=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '--no-optional-locks',
];

/** Git's output with the hardening above, or null when git fails. */
export function gitOutput(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync('git', [...SAFE, '-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      // A long untracked list or a large file at the base must not read as git failing.
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  } catch {
    return null;
  }
}

/** The repository settings for a folder, or null outside a Git checkout with a relay config. */
export function repoSettings(dir: string): RepoSettings | null {
  const root = gitOutput(dir, ['rev-parse', '--show-toplevel']);
  if (root === null || root === '') return null;
  const path = join(root, REPO_CONFIG);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new UsageError(`${path} is not valid JSON`);
  }
  const parsed = RepoConfig.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new UsageError(`${path}: ${issue?.path.join('.') ?? ''} ${issue?.message ?? 'invalid'}`);
  }
  return {
    root,
    repository: parsed.data.repository,
    workflowsDir: join(root, parsed.data.workflows ?? DEFAULT_WORKFLOWS_DIR),
  };
}

/** The repository root and workflows folder a preview reads; the relay config is optional. */
export function previewRoots(dir: string): {
  readonly root: string;
  readonly workflowsDir: string;
} {
  const settings = repoSettings(dir);
  if (settings !== null) return settings;
  const root = gitOutput(dir, ['rev-parse', '--show-toplevel']);
  if (root === null || root === '') throw new UsageError(`${dir} is not in a Git checkout`);
  return { root, workflowsDir: join(root, DEFAULT_WORKFLOWS_DIR) };
}

/**
 * The link a deploy of `file` sets, or null when the file isn't in a repository with a relay
 * config. The file must be committed as it is: the commit is what the server records.
 */
export function gitDeployOf(file: string, refOption: string | undefined): GitDeploy | null {
  const typed = resolve(file);
  const dir = dirname(typed);
  const settings = repoSettings(dir);
  if (settings === null) return null;
  // The path as typed, never a symlink's target, so the link names the file the repository holds.
  if (lstatSync(typed).isSymbolicLink()) {
    throw new UsageError(`${file} is a symlink; deploy the file in the repository itself`);
  }
  const path = gitOutput(dir, [
    'ls-files',
    '--full-name',
    '--error-unmatch',
    '--',
    basename(typed),
  ]);
  if (path === null || path === '') {
    throw new UsageError(
      `${file} isn't tracked by Git (new or ignored); commit it first, or deploy with --no-git`,
    );
  }
  const status = gitOutput(settings.root, ['status', '--porcelain', '--', path]);
  if (status === null) throw new UsageError(`git status failed in ${settings.root}`);
  if (status !== '') {
    throw new UsageError(
      `${path} has changes Git hasn't committed; commit it first, or deploy with --no-git`,
    );
  }
  const commit = gitOutput(settings.root, ['rev-parse', 'HEAD']);
  if (commit === null) throw new UsageError(`${settings.root} has no commit yet`);
  const branch = gitOutput(settings.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const ref = refOption ?? (branch === null || branch === 'HEAD' ? undefined : branch);
  if (ref === undefined) {
    throw new UsageError('HEAD is detached; pass --ref <branch> to name the branch it deploys');
  }
  const link = PutGitSourceRequest.safeParse({
    repository: settings.repository,
    path,
    ref,
    commit,
  });
  if (!link.success) {
    const issue = link.error.issues[0];
    throw new UsageError(
      `can't link ${path}: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`,
    );
  }
  return link.data;
}
