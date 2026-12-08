import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { EXIT } from '../../src/cli.js';
import { fakeApi, run, type Call } from '../support/fake-api.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'relay-445-'));
const doc = {
  relay_settings: 1,
  runtime: { hook_ip: 120, hook_workflow: null, api_key: null },
};
const diff = {
  applied: false,
  changes: [{ key: 'api_key', before: null, after: 77, version: 0 }],
  versions: { hook_ip: 1, api_key: 0 },
};
const bodyOf = (call: Call): unknown => JSON.parse(call.body);

describe('relay settings', () => {
  it('REQ-445: export prints the document as YAML, or writes it to --out', async () => {
    const api = fakeApi({ 'GET /settings/export': () => Response.json(doc) });
    const printed = await run(['settings', 'export'], api.fetch);
    expect(printed.code).toBe(EXIT.ok);
    expect(parse(printed.out.join('\n'))).toEqual(doc);
    expect(printed.out[0]).toMatch(/^# Relay workspace settings/);

    const cwd = tmp();
    const written = await run(['settings', 'export', '--out', 'settings.yaml'], api.fetch, {
      cwd,
    });
    const target = join(cwd, 'settings.yaml');
    expect(written.out).toEqual([`exported settings to ${target}`]);
    expect(parse(readFileSync(target, 'utf8'))).toEqual(doc);
  });

  it('REQ-445: import shows the diff and writes nothing without --apply', async () => {
    const file = join(tmp(), 's.yaml');
    writeFileSync(file, 'relay_settings: 1\nruntime:\n  hook_ip: 120\n  api_key: 77\n');
    const api = fakeApi({ 'POST /settings/import': () => Response.json(diff) });
    const res = await run(['settings', 'import', file], api.fetch);
    expect([res.code, res.out]).toEqual([EXIT.ok, ['api_key: inherit -> 77']]);
    expect(api.calls.map(bodyOf)).toEqual([
      { document: { relay_settings: 1, runtime: { hook_ip: 120, api_key: 77 } }, apply: false },
    ]);
    const flagged = await run(['settings', 'import', file, '--exit-code'], api.fetch);
    expect(flagged.code).toBe(EXIT.changed);
  });

  it('REQ-445: --apply sends back the versions the diff saw', async () => {
    const file = join(tmp(), 's.json');
    writeFileSync(file, JSON.stringify({ relay_settings: 1, runtime: { api_key: 77 } }));
    const api = fakeApi({
      'POST /settings/import': (call) => {
        const body = bodyOf(call);
        return typeof body === 'object' && body !== null && 'versions' in body
          ? Response.json({ ...diff, applied: true })
          : Response.json(diff);
      },
    });
    const res = await run(['settings', 'import', file, '--apply'], api.fetch);
    expect([res.code, res.out]).toEqual([
      EXIT.ok,
      ['api_key: inherit -> 77', 'applied 1 change(s)'],
    ]);
    expect(api.calls.map(bodyOf)[1]).toEqual({
      document: { relay_settings: 1, runtime: { api_key: 77 } },
      apply: true,
      versions: diff.versions,
    });
  });

  it('REQ-445: a 409 on apply is reported and fails; a file that is not a document is a usage error', async () => {
    const file = join(tmp(), 's.yaml');
    writeFileSync(file, 'relay_settings: 1\nruntime:\n  api_key: 77\n');
    let calls = 0;
    const api = fakeApi({
      'POST /settings/import': () => {
        calls += 1;
        return calls === 1
          ? Response.json(diff)
          : Response.json(
              { error: { code: 'revision_conflict', message: 'Setting changed.' } },
              { status: 409 },
            );
      },
    });
    const conflict = await run(['settings', 'import', file, '--apply'], api.fetch);
    expect(conflict.code).toBe(EXIT.failed);
    expect(conflict.err.join('\n')).toContain('409 revision_conflict');

    const bad = join(tmp(), 'bad.yaml');
    writeFileSync(bad, 'relay_settings: 2\nruntime: {}\n');
    const refused = await run(['settings', 'import', bad], fakeApi({}).fetch);
    expect(refused.code).toBe(EXIT.usage);
    expect(refused.err[0]).toContain('is not a settings document');
    expect((await run(['settings', 'frob'], fakeApi({}).fetch)).code).toBe(EXIT.usage);
  });
});
