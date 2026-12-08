import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { githubAnswerFor, githubCallsFromManifests, mockGithub } from '../../src/mock-github.js';
import { loadShowcaseManifests } from '../../src/scripted-model.js';

// REQ-509 part three: the demo's mock GitHub answers the incident showcase's revert call with the
// template's own sample answer, for the stored token only, and refuses anything else.
const TEMPLATES = fileURLToPath(new URL('../../../../templates', import.meta.url));
const calls = githubCallsFromManifests(loadShowcaseManifests(TEMPLATES));
const PULLS = '/repos/example-org/shop/pulls';
const revert = (pr: string) => ({
  title: `Revert #${pr}`,
  head: `revert-${pr}`,
  base: 'main',
  body: 'whatever the AI summary said',
});

describe('REQ-509: mock GitHub for the incident showcase', () => {
  it('REQ-509: scripts the incident showcase revert call, and nothing else', () => {
    expect(calls.map((c) => `${c.templateId}/${c.nodeId} ${c.method} ${c.path}`)).toEqual([
      `wf_incident_rollback/open_revert POST ${PULLS}`,
    ]);
    // Only samples that reach GitHub: the declined and no-rollback ones never call it.
    expect(calls[0]?.samples.map((s) => s.name)).toEqual([
      'Rollback approved',
      'GitHub refuses the revert',
    ]);
  });

  it('REQ-509: answers each sample with its own status and body', () => {
    expect(githubAnswerFor(calls, 'POST', PULLS, revert('812'))).toEqual({
      ok: true,
      status: 201,
      body: { number: 813, html_url: 'https://github.com/example-org/shop/pull/813' },
      sample: 'Rollback approved',
    });
    expect(githubAnswerFor(calls, 'POST', PULLS, revert('790'))).toMatchObject({
      ok: true,
      status: 422,
      body: { message: 'Reference does not exist' },
    });
  });

  it('REQ-509: refuses an edited input, another path and a body that is not an object', () => {
    expect(githubAnswerFor(calls, 'POST', PULLS, revert('999'))).toMatchObject({
      ok: false,
      status: 422,
      code: 'no_sample',
    });
    expect(
      githubAnswerFor(calls, 'POST', PULLS, { ...revert('812'), base: 'release' }),
    ).toMatchObject({ ok: false, code: 'no_sample' });
    expect(githubAnswerFor(calls, 'GET', PULLS, revert('812'))).toMatchObject({
      ok: false,
      status: 404,
      code: 'no_call',
    });
    expect(githubAnswerFor(calls, 'POST', '/repos/other/repo/pulls', revert('812'))).toMatchObject({
      ok: false,
      code: 'no_call',
    });
    expect(githubAnswerFor(calls, 'POST', PULLS, [revert('812')])).toMatchObject({
      ok: false,
      code: 'no_sample',
    });
  });

  it('REQ-509: refuses rather than picks when samples with one request answer differently', () => {
    const twin = (status: number) => ({
      name: `answers ${String(status)}`,
      fixtures: {
        trigger: { body: { pr: '1' } },
        http: { call: { status, body: {} } },
      },
    });
    const same = githubCallsFromManifests([
      {
        id: 'wf_twin',
        definition: {
          nodes: [
            {
              id: 'call',
              type: 'http_request',
              params: {
                method: 'POST',
                url: 'https://api.github.com/x',
                body: { head: 'b-{{trigger.body.pr}}' },
              },
            },
          ],
        },
        samples: [twin(201), twin(422)],
      },
    ]);
    expect(githubAnswerFor(same, 'POST', '/x', { head: 'b-1' })).toMatchObject({
      ok: false,
      code: 'ambiguous',
    });
  });

  describe('over HTTP', () => {
    const log = pino({ level: 'silent' });
    let stop: (() => Promise<void>) | undefined;
    afterEach(async () => {
      await stop?.();
      stop = undefined;
    });

    async function serve() {
      const gh = mockGithub({
        calls,
        authorization: 'Bearer demo-token-for-the-test-only',
        host: '127.0.0.1',
        port: 0,
        log,
      });
      const port = await gh.start();
      stop = () => gh.stop();
      const post = (body: unknown, authorization = 'Bearer demo-token-for-the-test-only') =>
        fetch(`http://127.0.0.1:${String(port)}${PULLS}`, {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const raw = (text: string) =>
        fetch(`http://127.0.0.1:${String(port)}${PULLS}`, {
          method: 'POST',
          headers: { authorization: 'Bearer demo-token-for-the-test-only' },
          body: text,
        });
      return { gh, post, raw };
    }

    it('REQ-509: opens the sample pull request for the stored token, and counts it', async () => {
      const { gh, post } = await serve();
      const res = await post(revert('812'));
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({
        number: 813,
        html_url: 'https://github.com/example-org/shop/pull/813',
      });
      const refused = await post(revert('790'));
      expect(refused.status).toBe(422);
      // A refusal opens nothing.
      expect(gh.opened()).toBe(1);
    });

    it('REQ-509: answers 401 without the stored token, before reading the body', async () => {
      const { gh, post } = await serve();
      for (const auth of ['', 'Bearer wrong', 'demo-token-for-the-test-only']) {
        const res = await post(revert('812'), auth);
        expect(res.status, auth).toBe(401);
      }
      expect(gh.opened()).toBe(0);
    });

    it('REQ-509: a body that is not JSON gets a 400', async () => {
      const { raw } = await serve();
      const res = await raw('{not json');
      expect(res.status).toBe(400);
    });
  });
});
