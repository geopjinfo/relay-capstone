import { z } from 'zod';
import { Timestamp } from './common.js';

/**
 * The header a Git deploy sends on a definition write (REQ-504): the commit the file came from.
 * A workflow managed in Git refuses edits without it, so the console can't drift from the file.
 */
export const GIT_COMMIT_HEADER = 'relay-git-commit';

/**
 * The header a Git deploy may add beside the commit (REQ-506): the pull request that merged it,
 * recorded on the new version and in the audit. Ignored without a valid commit header.
 */
export const GIT_PULL_REQUEST_HEADER = 'relay-git-pull-request';

/**
 * An https link of plain ASCII URL characters: a host, an optional port and a path, with no
 * credentials, query or fragment, and nothing (quotes, brackets, `<`) that could break out of
 * Markdown or HTML wherever it is shown later. Versions are immutable, so the bar is set here.
 * The migration's CHECK repeats it (0099_version_git).
 */
export const GIT_PULL_REQUEST_PATTERN =
  /^https:\/\/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(:[0-9]{1,5})?(\/[A-Za-z0-9._~%/+-]*)?$/;
export const GIT_PULL_REQUEST_MAX = 500;

/** SHA-1 or SHA-256 object names, lower case, as `git rev-parse HEAD` prints them. */
export const GIT_COMMIT_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const Repository = z
  .string()
  .min(9)
  .max(500)
  // No userinfo: a clone url with a token in it would be shown to every reader and audited.
  .regex(/^https:\/\/[^\s?#@]+$/, {
    error: 'must be an https url with no credentials, query or fragment',
  })
  .describe('The repository as a browser opens it, such as https://github.com/acme/flows');
const RepoPath = z
  .string()
  .min(1)
  .max(500)
  .refine((p) => !p.startsWith('/') && !/(^|\/)\.\.(\/|$)/.test(p) && !/[\\\s]/.test(p), {
    error: 'must be relative to the repository root, with forward slashes and no .. segment',
  })
  .describe('The definition file, relative to the repository root');
const Ref = z
  .string()
  .min(1)
  .max(255)
  .regex(/^\S+$/, { error: 'must have no spaces' })
  .describe('The branch the file is deployed from');
const Commit = z
  .string()
  .regex(GIT_COMMIT_PATTERN, { error: 'must be a full lower-case commit id' })
  .describe('The commit the deployed file came from');

export const PutGitSourceRequest = z.strictObject({
  repository: Repository,
  path: RepoPath,
  ref: Ref,
  commit: Commit,
});
export type PutGitSourceRequest = z.infer<typeof PutGitSourceRequest>;

export const GitSource = z.object({
  workflow_id: z.string(),
  repository: z.string(),
  path: z.string(),
  ref: z.string(),
  commit: z.string(),
  file_url: z
    .string()
    .nullable()
    .describe('A link to the file at that commit, for GitHub and GitLab; null for other hosts'),
  updated_by: z.string(),
  updated_at: Timestamp,
});
export type GitSource = z.infer<typeof GitSource>;

export const GitSourceResponse = z.object({
  git: GitSource.nullable().describe('Null when the workflow is not managed in Git'),
});
export type GitSourceResponse = z.infer<typeof GitSourceResponse>;
