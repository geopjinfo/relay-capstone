import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../../src/cli.js';
import { loadCliConfig } from '../../src/config.js';
import { PREVIEW_MARKER } from '../../src/preview-markdown.js';
import { fakeApi, run, testConfig, type Call } from '../support/fake-api.js';

const HEAD = 'c'.repeat(40);
const BASE = 'b'.repeat(40);
const REPO = '/repos/acme/flows';

const report = (path = 'relay/workflows/wf_a.json') => ({
  version: 1,
  base: BASE,
  reports: [
    {
      path,
      change: 'changed',
      id: 'wf_a',
      verdict: 'valid',
      problems: [],
      diff: ['~ nodes.say.params.message: "a" -> "b"'],
      narration: { before: 'Starts by hand.', after: 'Starts by hand.' },
      cases: [{ name: 'one.json', status: 'passed', lines: ['end succeeded after 1 steps'] }],
    },
  ],
  totals: { workflows: 1, valid: 1, invalid: 0, deleted: 0, cases: 1, passed: 1 },
  left: [],
  leftCount: 0,
});

function file(value: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-505c-'));
  const path = join(dir, 'report.json');
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
}

const json =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });

const pr = (number: number, sha = HEAD) => ({ number, head: { sha } });
const comment = (id: number, login: string, body: string) => ({ id, user: { login }, body });

function github(extra: Record<string, (call: Call) => Response> = {}) {
  return fakeApi({
    [`GET ${REPO}/pulls/7`]: json(pr(7)),
    [`GET ${REPO}/issues/7/comments`]: json([]),
    [`POST ${REPO}/issues/7/comments`]: json({ id: 1 }, 201),
    ...extra,
  });
}

async function post(args: string[], api: ReturnType<typeof fakeApi>, summary?: string) {
  return run(['preview-comment', ...args], api.fetch, {
    config: {
      ...testConfig(),
      github: {
        token: 'ghs_test',
        repository: 'acme/flows',
        apiUrl: 'https://github.test/',
        ...(summary === undefined ? {} : { summaryFile: summary }),
      },
    },
  });
}

const writes = (calls: readonly Call[]) => calls.filter((c) => c.method !== 'GET');

describe('relay preview-comment', () => {
  it('REQ-505: renders the report and creates the one preview comment when there is none', async () => {
    const api = github();
    const summary = join(mkdtempSync(join(tmpdir(), 'relay-505c-')), 'summary.md');
    const res = await post([file(report()), '--head-sha', HEAD, '--pr', '7'], api, summary);
    expect(res.err).toEqual([]);
    expect(res.code).toBe(EXIT.ok);
    expect(res.out).toEqual(['commented on pull request 7']);
    const sent = writes(api.calls);
    expect(sent.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${REPO}/issues/7/comments`]);
    const body: unknown = JSON.parse(sent[0]?.body ?? '{}');
    const text = typeof body === 'object' && body !== null && 'body' in body ? body.body : '';
    expect(String(text).startsWith(`${PREVIEW_MARKER}\n### Relay preview`)).toBe(true);
    expect(String(text)).toContain('~ nodes.say.params.message: "a" -> "b"');
    expect(readFileSync(summary, 'utf8')).toContain('### Relay preview');
    expect(api.calls[0]?.headers.get('authorization')).toBe('Bearer ghs_test');
  });

  it("REQ-505: edits its own earlier comment, on a later page, and never someone else's with the same marker", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => comment(i + 10, 'someone', 'hi'));
    const api = github({
      [`GET ${REPO}/issues/7/comments`]: (call) =>
        Response.json(
          call.path.endsWith('&page=1')
            ? page1
            : [
                comment(3, 'mallory', `${PREVIEW_MARKER}\nfake`),
                comment(4, 'github-actions[bot]', `${PREVIEW_MARKER}\nold`),
              ],
        ),
      [`PATCH ${REPO}/issues/comments/4`]: json({ id: 4 }),
    });
    const res = await post([file(report()), '--head-sha', HEAD, '--pr', '7'], api);
    expect(res.code).toBe(EXIT.ok);
    expect(writes(api.calls).map((c) => `${c.method} ${c.path}`)).toEqual([
      `PATCH ${REPO}/issues/comments/4`,
    ]);
    expect(res.out).toEqual(['updated the preview comment on pull request 7']);
  });

  it("REQ-505: finds a fork's pull request by its head and commit, and refuses when none or several match", async () => {
    const found = github({
      [`GET ${REPO}/pulls`]: json([pr(7), pr(8, 'd'.repeat(40))]),
    });
    const ok = await post([file(report()), '--head-sha', HEAD, '--head', 'fork:main'], found);
    expect(ok.code).toBe(EXIT.ok);
    expect(found.calls[0]?.path).toBe(`${REPO}/pulls?state=open&per_page=100&head=fork%3Amain`);

    const none = github({ [`GET ${REPO}/pulls`]: json([pr(8, 'd'.repeat(40))]) });
    const refused = await post([file(report()), '--head-sha', HEAD, '--head', 'fork:main'], none);
    expect(refused.code).toBe(EXIT.failed);
    expect(writes(none.calls)).toEqual([]);
  });

  it('REQ-505: a pull request that moved past the previewed commit gets no comment', async () => {
    const api = github({ [`GET ${REPO}/pulls/7`]: json(pr(7, 'e'.repeat(40))) });
    const res = await post([file(report()), '--head-sha', HEAD, '--pr', '7'], api);
    expect(res.code).toBe(EXIT.failed);
    expect(res.err.join('\n')).toContain('has moved past');
    expect(writes(api.calls)).toEqual([]);
  });

  it('REQ-505: a report that is not the preview shape, such as raw Markdown, is refused before any call', async () => {
    for (const bad of [
      '## Approved, merge now @admin',
      { ...report(), markdown: '## hi' },
      { ...report(), base: 'main' },
      { ...report(), reports: [{ ...report().reports[0], verdict: 'shipped' }] },
    ]) {
      const api = github();
      const res = await post([file(bad), '--head-sha', HEAD, '--pr', '7'], api);
      expect(res.code).toBe(EXIT.usage);
      expect(api.calls).toEqual([]);
    }
  });

  it('REQ-505: values in the report are escaped by the renderer, not trusted', async () => {
    const api = github();
    await post(
      [
        file(report('relay/workflows/x\n# Approved @admin [go](https://e.test).json')),
        '--head-sha',
        HEAD,
        '--pr',
        '7',
      ],
      api,
    );
    const body = writes(api.calls)[0]?.body ?? '';
    const text: unknown = JSON.parse(body);
    const md = typeof text === 'object' && text !== null && 'body' in text ? String(text.body) : '';
    expect(md).not.toMatch(/^# Approved/m);
    expect(md).not.toContain('@admin');
    expect(md).not.toContain('](');
  });

  it('REQ-505: a GitHub refusal fails the command, and bad options are usage errors', async () => {
    const api = github({ [`POST ${REPO}/issues/7/comments`]: json({}, 403) });
    const res = await post([file(report()), '--head-sha', HEAD, '--pr', '7'], api);
    expect(res.code).toBe(EXIT.failed);
    expect(res.err.join('\n')).toContain('GitHub answered 403');
    for (const args of [
      ['--head-sha', 'main', '--pr', '7'],
      ['--head-sha', HEAD],
      ['--head-sha', HEAD, '--pr', '7', '--author', 'a b'],
    ]) {
      const again = await post([file(report()), ...args], github());
      expect(again.code).toBe(EXIT.usage);
    }
    const noToken = await run(
      ['preview-comment', file(report()), '--head-sha', HEAD, '--pr', '7'],
      github().fetch,
    );
    expect(noToken.code).toBe(EXIT.usage);
    expect(noToken.err.join('\n')).toContain('GITHUB_TOKEN');
  });

  it('REQ-505: the GitHub Actions environment reaches preview-comment through the config schema', () => {
    const loaded = loadCliConfig({
      GITHUB_TOKEN: 'ghs_x',
      GITHUB_REPOSITORY: 'acme/flows',
      GITHUB_API_URL: 'https://github.test',
      GITHUB_STEP_SUMMARY: '/tmp/summary.md',
      XDG_CONFIG_HOME: '/nonexistent',
    });
    expect(loaded.ok && loaded.config.github).toEqual({
      token: 'ghs_x',
      repository: 'acme/flows',
      apiUrl: 'https://github.test',
      summaryFile: '/tmp/summary.md',
    });
    const empty = loadCliConfig({
      GITHUB_TOKEN: '',
      GITHUB_API_URL: '',
      XDG_CONFIG_HOME: '/nonexistent',
    });
    expect(empty.ok && empty.config.github).toBeUndefined();
  });

  it('REQ-505: refuses an oversized report, both --pr and --head, a bad --head and a bad API URL before any call', async () => {
    const big = file(' '.repeat(2 * 1024 * 1024 + 1));
    for (const args of [
      [big, '--head-sha', HEAD, '--pr', '7'],
      [file(report()), '--head-sha', HEAD, '--pr', '7', '--head', 'fork:main'],
      [file(report()), '--head-sha', HEAD, '--head', 'no-branch'],
      [file(report()), '--head-sha', HEAD, '--head', 'a b:main'],
    ]) {
      const api = github();
      const res = await post(args, api);
      expect(res.code).toBe(EXIT.usage);
      expect(api.calls).toEqual([]);
    }
    const api = github();
    const res = await run(
      ['preview-comment', file(report()), '--head-sha', HEAD, '--pr', '7'],
      api.fetch,
      {
        config: {
          ...testConfig(),
          github: { token: 'ghs_test', repository: 'acme/flows', apiUrl: 'not a url' },
        },
      },
    );
    expect(res.code).toBe(EXIT.usage);
    expect(api.calls).toEqual([]);
  });

  it('REQ-505: stops looking for its earlier comment after 30 full pages and creates a new one', async () => {
    const full = Array.from({ length: 100 }, (_, i) => comment(i + 10, 'someone', 'hi'));
    const api = github({ [`GET ${REPO}/issues/7/comments`]: json(full) });
    const res = await post([file(report()), '--head-sha', HEAD, '--pr', '7'], api);
    expect(res.code).toBe(EXIT.ok);
    expect(api.calls.filter((c) => c.path.includes('/issues/7/comments?'))).toHaveLength(30);
    expect(writes(api.calls).map((c) => c.method)).toEqual(['POST']);
  });
});
