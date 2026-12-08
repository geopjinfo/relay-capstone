import { ApiFailure } from './common.js';

export const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** What a GitHub REST call needs: the Actions job's token and API address. */
export interface GitHubEnv {
  readonly token: string;
  readonly apiUrl: string;
}

export type Fetch = (request: Request) => Promise<Response>;

export class GitHub {
  constructor(
    private readonly env: GitHubEnv,
    private readonly fetch: Fetch,
  ) {}

  async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const request = new Request(`${this.env.apiUrl.replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.env.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'relay-cli',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    let res: Response;
    try {
      res = await this.fetch(request);
    } catch (err) {
      throw new ApiFailure([`can't reach GitHub for ${method} ${path}: ${String(err)}`]);
    }
    if (!res.ok) {
      throw new ApiFailure([`GitHub answered ${String(res.status)} to ${method} ${path}`]);
    }
    if (res.status === 204) return null;
    try {
      return await res.json();
    } catch (err) {
      throw new ApiFailure([`GitHub's answer to ${method} ${path} wasn't JSON: ${String(err)}`]);
    }
  }
}

export const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

/**
 * The pull request that merged `sha` (REQ-506): of the pull requests GitHub associates with the
 * commit, the one whose merge commit it is. Null for a direct push, or when several claim it.
 */
export async function mergedPullRequest(
  gh: GitHub,
  repository: string,
  sha: string,
): Promise<string | null> {
  if (!REPO.test(repository)) throw new ApiFailure(['GITHUB_REPOSITORY must be owner/name']);
  if (!SHA.test(sha)) throw new ApiFailure([`${sha} is not a full commit id`]);
  const list = await gh.call('GET', `/repos/${repository}/commits/${sha}/pulls?per_page=100`);
  const items: unknown[] = Array.isArray(list) ? list : [];
  const merged = items.filter(
    (pr) => field(pr, 'merge_commit_sha') === sha && typeof field(pr, 'merged_at') === 'string',
  );
  const url = field(merged[0], 'html_url');
  return merged.length === 1 && typeof url === 'string' ? url : null;
}
