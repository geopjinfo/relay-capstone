import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { ApiFailure, EXIT, UsageError, type ExitCode } from './common.js';
import { PREVIEW_MARKER, renderPreview } from './preview-markdown.js';
import { PreviewReport } from './preview-report.js';

/** The report file is small; anything bigger didn't come from `relay preview --report`. */
const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 30;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/;

export interface CommentEnv {
  /** A token that can write issue comments: the comment job's `GITHUB_TOKEN`. */
  readonly token: string;
  readonly repository: string;
  readonly apiUrl: string;
  readonly summaryFile: string | undefined;
}

export interface CommentOptions {
  readonly report: string;
  /** The commit the preview ran on; the pull request must still have it as its head. */
  readonly headSha: string;
  /** The pull request, when the caller knows it (a same-repository run). */
  readonly pr: number | undefined;
  /** `owner:branch` of the head, to find the pull request of a fork's run. */
  readonly head: string | undefined;
  /** Whose earlier comment is edited; a comment by anyone else is never touched. */
  readonly author: string;
}

type Fetch = (request: Request) => Promise<Response>;

class GitHub {
  constructor(
    private readonly env: CommentEnv,
    private readonly fetch: Fetch,
  ) {}

  async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const request = new Request(`${this.env.apiUrl.replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.env.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'relay-preview',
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

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

/** The open pull request whose head is still the previewed commit, or a usage error. */
async function pullRequest(gh: GitHub, repo: string, opts: CommentOptions): Promise<number> {
  if (opts.pr !== undefined) {
    const pr = await gh.call('GET', `/repos/${repo}/pulls/${String(opts.pr)}`);
    if (field(field(pr, 'head'), 'sha') !== opts.headSha) {
      throw new ApiFailure([`pull request ${String(opts.pr)} has moved past ${opts.headSha}`]);
    }
    return opts.pr;
  }
  if (opts.head === undefined) throw new UsageError('preview-comment needs --pr or --head');
  const list = await gh.call(
    'GET',
    `/repos/${repo}/pulls?state=open&per_page=100&head=${encodeURIComponent(opts.head)}`,
  );
  const matches = (Array.isArray(list) ? list : []).filter(
    (pr: unknown) => field(field(pr, 'head'), 'sha') === opts.headSha,
  );
  const number: unknown = matches.length === 1 ? field(matches[0], 'number') : undefined;
  if (typeof number !== 'number') {
    throw new ApiFailure([
      `no single open pull request from ${opts.head} at ${opts.headSha} (found ${String(matches.length)})`,
    ]);
  }
  return number;
}

/** The id of this author's earlier preview comment on the pull request, if there is one. */
async function earlierComment(
  gh: GitHub,
  repo: string,
  pr: number,
  author: string,
): Promise<number | null> {
  for (let page = 1; page <= MAX_PAGES; page++) {
    const list = await gh.call(
      'GET',
      `/repos/${repo}/issues/${String(pr)}/comments?per_page=100&page=${String(page)}`,
    );
    const comments: readonly unknown[] = Array.isArray(list) ? list : [];
    for (const c of comments) {
      const body = field(c, 'body');
      const id = field(c, 'id');
      if (
        field(field(c, 'user'), 'login') === author &&
        typeof body === 'string' &&
        body.startsWith(PREVIEW_MARKER) &&
        typeof id === 'number'
      ) {
        return id;
      }
    }
    if (comments.length < 100) return null;
  }
  return null;
}

function readReport(path: string): PreviewReport {
  if (statSync(path).size > MAX_REPORT_BYTES) throw new UsageError(`${path} is too large`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new UsageError(`${path} is not valid JSON`);
  }
  const parsed = PreviewReport.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new UsageError(
      `${path} is not a preview report: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`,
    );
  }
  return parsed.data;
}

/**
 * `relay preview-comment <report.json>` (REQ-505): renders the report and creates or edits the
 * one preview comment on the pull request. It runs in the job that holds a write token, which
 * never checks out the pull request (D-1597).
 */
export async function previewComment(
  io: { readonly out: (line: string) => void },
  env: CommentEnv,
  opts: CommentOptions,
  fetch: Fetch = globalThis.fetch,
): Promise<ExitCode> {
  if (!REPO.test(env.repository)) throw new UsageError('GITHUB_REPOSITORY must be owner/name');
  if (!SHA.test(opts.headSha)) throw new UsageError('--head-sha must be a full commit id');
  if (!LOGIN.test(opts.author)) throw new UsageError('--author must be a GitHub login');
  if (opts.head !== undefined && !/^[A-Za-z0-9-]{1,39}:[^\s]{1,255}$/.test(opts.head)) {
    throw new UsageError('--head must be owner:branch');
  }
  if ((opts.pr === undefined) === (opts.head === undefined)) {
    throw new UsageError('preview-comment needs one of --pr or --head');
  }
  try {
    new URL(env.apiUrl);
  } catch {
    throw new UsageError('GITHUB_API_URL must be a URL');
  }
  const report = readReport(opts.report);
  const markdown = renderPreview({
    base: report.base,
    reports: report.reports,
    totals: report.totals,
    left: report.left,
    leftCount: report.leftCount,
  });
  if (env.summaryFile !== undefined) appendFileSync(env.summaryFile, `${markdown}\n`);
  const gh = new GitHub(env, fetch);
  const pr = await pullRequest(gh, env.repository, opts);
  const earlier = await earlierComment(gh, env.repository, pr, opts.author);
  if (earlier === null) {
    await gh.call('POST', `/repos/${env.repository}/issues/${String(pr)}/comments`, {
      body: markdown,
    });
    io.out(`commented on pull request ${String(pr)}`);
  } else {
    await gh.call('PATCH', `/repos/${env.repository}/issues/comments/${String(earlier)}`, {
      body: markdown,
    });
    io.out(`updated the preview comment on pull request ${String(pr)}`);
  }
  return EXIT.ok;
}
