import { describe, expect, it } from 'vitest';
import { EXIT, USAGE } from '../../src/cli.js';
import { fakeApi, run } from '../support/fake-api.js';

const check = (name: string, status: string, summary = `${name} summary`) => ({
  name,
  status,
  summary,
  details: {},
});

const answer = (status: string, checks: ReturnType<typeof check>[]) => ({
  status,
  checked_at: '2026-12-05T12:00:00.000Z',
  checks,
});

const healthApi = (body: unknown, status = 200) =>
  fakeApi({ 'GET /ops/health': () => Response.json(body, { status }) });

describe('relay doctor (REQ-375)', () => {
  it('REQ-375: prints one line a check and exits 0 when all are ok or off', async () => {
    const api = healthApi(
      answer('ok', [
        check('clock', 'ok', 'The database clock is 3 ms ahead'),
        check('retention', 'off'),
      ]),
    );
    const res = await run(['doctor'], api.fetch);
    expect(res.code).toBe(EXIT.ok);
    expect(res.out).toEqual([
      'ok   clock      The database clock is 3 ms ahead',
      'off  retention  retention summary',
      'ok at 2026-12-05T12:00:00.000Z',
    ]);
    expect(api.calls.map((c) => [c.method, c.path, c.headers.get('authorization')])).toEqual([
      ['GET', '/ops/health', 'Bearer tok_cli'],
    ]);
  });

  it('REQ-375: a warning exits 0, or 1 with --strict; a failure always exits 1', async () => {
    const warn = healthApi(answer('warn', [check('workers', 'warn')]));
    expect((await run(['doctor'], warn.fetch)).code).toBe(EXIT.ok);
    expect((await run(['doctor', '--strict'], warn.fetch)).code).toBe(EXIT.failed);
    const failed = healthApi(answer('fail', [check('queue', 'fail')]));
    const res = await run(['doctor'], failed.fetch);
    expect(res.code).toBe(EXIT.failed);
    expect(res.out[0]).toBe('FAIL queue      queue summary');
  });

  it('REQ-375: --json prints the answer as it came', async () => {
    const body = answer('ok', [check('clock', 'ok')]);
    const res = await run(['doctor', '--json'], healthApi(body).fetch);
    expect(res.code).toBe(EXIT.ok);
    expect(JSON.parse(res.out.join('\n'))).toEqual(body);
  });

  it('REQ-375: a refusal or a graded api exits 1 with the error, and a positional is a usage error', async () => {
    const refused = healthApi(
      { error: { code: 'forbidden', message: 'This API key lacks the settings:manage scope' } },
      403,
    );
    const res = await run(['doctor'], refused.fetch);
    expect([res.code, res.err]).toEqual([
      EXIT.failed,
      ['403 forbidden: This API key lacks the settings:manage scope'],
    ]);
    const graded = healthApi({ error: { code: 'not_found', message: 'Route not found' } }, 404);
    expect((await run(['doctor'], graded.fetch)).code).toBe(EXIT.failed);
    expect((await run(['doctor', 'extra'])).code).toBe(EXIT.usage);
    expect((await run(['publish', 'wf_x', '--json'])).code).toBe(EXIT.usage);
    expect(USAGE).toContain('doctor');
  });
});
