import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GIT_PULL_REQUEST_PATTERN, VersionDetail, VersionList } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_TYPE = { 'content-type': 'application/json' };
const WF = 'wf_slow_fulfillment';
const COMMIT = 'a'.repeat(40);
const PR = 'https://github.com/acme/flows/pull/42';

/** A Git deploy's headers; `pr` alone tests that a link needs its commit. */
const gitHeaders = (commit?: string, pr?: string): Record<string, string> => ({
  ...(commit === undefined ? {} : { 'relay-git-commit': commit }),
  ...(pr === undefined ? {} : { 'relay-git-pull-request': pr }),
});

async function harness(gitWorkflows: boolean): Promise<ApiHarness> {
  const h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      ...(gitWorkflows ? { RELAY_GIT_WORKFLOWS: 'true' } : {}),
    },
  });
  await h.seed();
  return h;
}

/** Edits the description, so the next publish makes a new version, then publishes. */
async function deploy(h: ApiHarness, headers: Record<string, string>, note: string) {
  const got = await h.app.inject({ method: 'GET', url: `/workflows/${WF}`, headers: AUTH });
  const parsed: unknown = JSON.parse(got.body);
  if (typeof parsed !== 'object' || parsed === null || !('definition' in parsed)) {
    throw new Error('no definition');
  }
  const definition = parsed.definition;
  if (typeof definition !== 'object' || definition === null) throw new Error('no definition');
  const put = await h.app.inject({
    method: 'PUT',
    url: `/workflows/${WF}`,
    headers: { ...AUTH, ...JSON_TYPE, ...headers },
    payload: JSON.stringify({ ...definition, description: note }),
  });
  expect(put.statusCode, put.body).toBe(200);
  const pub = await h.app.inject({
    method: 'POST',
    url: `/workflows/${WF}/publish`,
    headers: { ...AUTH, ...headers },
  });
  expect(pub.statusCode, pub.body).toBe(200);
}

async function versions(h: ApiHarness) {
  const res = await h.app.inject({
    method: 'GET',
    url: `/workflows/${WF}/versions`,
    headers: AUTH,
  });
  expect(res.statusCode, res.body).toBe(200);
  return VersionList.parse(JSON.parse(res.body));
}

async function version(h: ApiHarness, n: number) {
  const res = await h.app.inject({
    method: 'GET',
    url: `/workflows/${WF}/versions/${String(n)}`,
    headers: AUTH,
  });
  expect(res.statusCode, res.body).toBe(200);
  return VersionDetail.parse(JSON.parse(res.body));
}

const lastPublished = (h: ApiHarness) =>
  h.db
    .selectFrom('audit_events')
    .select('summary')
    .where('target_id', '=', WF)
    .where('action', '=', 'published')
    .orderBy('id', 'desc')
    .executeTakeFirstOrThrow();

describe('deploy on merge records the commit and pull request (RELAY_GIT_WORKFLOWS)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await harness(true);
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-506: a Git deploy that names its pull request records both on the new version and in the audit', async () => {
    await deploy(h, gitHeaders(COMMIT, PR), 'from a merge');
    const list = await versions(h);
    const newest = list.versions[0];
    expect(newest?.git).toEqual({ commit: COMMIT, pull_request: PR });
    expect((await version(h, newest?.version ?? 0)).git).toEqual({
      commit: COMMIT,
      pull_request: PR,
    });
    expect((await lastPublished(h)).summary).toMatchObject({
      git_commit: COMMIT,
      git_pull_request: PR,
    });
    const updated = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('target_id', '=', WF)
      .where('action', '=', 'updated')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(updated.summary).toMatchObject({ git_commit: COMMIT, git_pull_request: PR });
  });

  it('REQ-506: a deploy with no pull request records the commit alone, and a console publish records nothing', async () => {
    const commit = 'b'.repeat(40);
    await deploy(h, gitHeaders(commit), 'pushed straight to main');
    expect((await versions(h)).versions[0]?.git).toEqual({ commit, pull_request: null });
    expect((await lastPublished(h)).summary).not.toHaveProperty('git_pull_request');

    await deploy(h, {}, 'from the console');
    expect((await versions(h)).versions[0]?.git).toBeNull();
  });

  it('REQ-506: a pull request link without a commit, or one that is not a plain https link, is dropped', async () => {
    await deploy(h, gitHeaders(undefined, PR), 'link with no commit');
    expect((await versions(h)).versions[0]?.git).toBeNull();
    expect((await lastPublished(h)).summary).not.toHaveProperty('git_pull_request');

    const commit = 'c'.repeat(40);
    for (const bad of [
      'http://github.com/acme/flows/pull/1',
      'https://user:tok@github.com/acme/flows/pull/1',
      'https://github.com/acme/flows/pull/1?x=1',
      `https://github.com/${'x'.repeat(500)}`,
    ]) {
      await deploy(h, gitHeaders(commit, bad), `bad link ${bad.slice(0, 30)}`);
      expect((await versions(h)).versions[0]?.git).toEqual({ commit, pull_request: null });
    }
  });

  it('REQ-506: publishing an unchanged definition again keeps the version and what it recorded first', async () => {
    await deploy(h, gitHeaders(COMMIT, PR), 'once');
    const before = (await versions(h)).versions[0];
    const again = await h.app.inject({
      method: 'POST',
      url: `/workflows/${WF}/publish`,
      headers: { ...AUTH, ...gitHeaders('d'.repeat(40), `${PR}0`) },
    });
    expect(again.statusCode, again.body).toBe(200);
    const after = (await versions(h)).versions[0];
    expect(after?.version).toBe(before?.version);
    expect(after?.git).toEqual({ commit: COMMIT, pull_request: PR });
  });

  it('REQ-506: a rollback records no deploy, even when it sends both headers', async () => {
    await deploy(h, gitHeaders(COMMIT, PR), 'before rollback');
    const first = (await versions(h)).versions.at(-1)?.version ?? 1;
    const res = await h.app.inject({
      method: 'POST',
      url: `/workflows/${WF}/versions/${String(first)}/rollback`,
      headers: { ...AUTH, ...gitHeaders('e'.repeat(40), PR) },
    });
    expect(res.statusCode, res.body).toBe(200);
    const newest = (await versions(h)).versions[0];
    expect(newest?.serving).toBe(true);
    expect(newest?.git).toBeNull();
    const audit = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('target_id', '=', WF)
      .where('action', '=', 'rolled_back')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    // The audit still says who sent it, as it does for the commit.
    expect(audit.summary).toMatchObject({ git_commit: 'e'.repeat(40), git_pull_request: PR });
  });

  it('REQ-506: the api and the database agree on which pull request links are plain https', async () => {
    const links = [
      PR,
      'https://gitlab.example.com:8443/group/sub/proj/-/merge_requests/7',
      'https://dev.azure.com/org/proj/_git/repo/pullrequest/12',
      'https://github.com/acme/flows/pull/1)![a](https://evil.test/i',
      'https://x.test/"><img src=x onerror=alert(1)>',
      'https://x.test/pull/1 2',
      'https://x.test/pull/\u00e9',
      'https:///pull/1',
      'https://./pull/1',
      'https://x.test/pull/1#c',
    ];
    let n = 9000;
    for (const link of links) {
      n += 1;
      const stored = await h.db
        .insertInto('workflow_versions')
        .values({
          workspace_id: 'ws_default',
          workflow_id: WF,
          version: n,
          definition: JSON.stringify({}),
          git_commit: COMMIT,
          git_pull_request: link,
        })
        .execute()
        .then(
          () => true,
          () => false,
        );
      expect(stored, link).toBe(GIT_PULL_REQUEST_PATTERN.test(link));
    }
    expect(links.filter((l) => GIT_PULL_REQUEST_PATTERN.test(l))).toHaveLength(3);
  });

  it('REQ-506: the database refuses a pull request link with no commit, and a commit that is not an object id', async () => {
    await expect(
      h.db
        .insertInto('workflow_versions')
        .values({
          workspace_id: 'ws_default',
          workflow_id: WF,
          version: 9999,
          definition: JSON.stringify({}),
          git_commit: null,
          git_pull_request: PR,
        })
        .execute(),
    ).rejects.toThrow(/workflow_versions_git_pull_request_check/);
    await expect(
      h.db
        .insertInto('workflow_versions')
        .values({
          workspace_id: 'ws_default',
          workflow_id: WF,
          version: 9998,
          definition: JSON.stringify({}),
          git_commit: 'main',
          git_pull_request: null,
        })
        .execute(),
    ).rejects.toThrow(/workflow_versions_git_commit_check/);
  });
});

describe('deploy on merge with RELAY_GIT_WORKFLOWS off', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await harness(false);
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-506: ignores both headers: no git block and no audit fields', async () => {
    await deploy(h, gitHeaders(COMMIT, PR), 'flag off');
    expect((await versions(h)).versions[0]?.git).toBeNull();
    expect((await lastPublished(h)).summary).not.toHaveProperty('git_commit');
  });
});
