import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import type { ErrorReport, ErrorReporter } from '@relay/clients';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLogger, REDACTED } from '../../../src/observability/logger.js';

const seeds: unknown = JSON.parse(
  readFileSync(new URL('../../../../../pack/data/seed_workflows.json', import.meta.url), 'utf8'),
);
const secretsOf = (text: string): string[] => [...new Set(text.match(/whsec_[a-z0-9_]+/g) ?? [])];

function capture() {
  const lines: string[] = [];
  const out = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(chunk.toString('utf8'));
      done();
    },
  });
  return {
    log: createLogger({ level: 'debug' }, out),
    lines,
  };
}

describe('api logger redaction', () => {
  it('REQ-021: seed definitions logged nested two levels deep carry none of the seed secrets', () => {
    const raw = JSON.stringify(seeds);
    const secrets = secretsOf(raw);
    expect(secrets.length).toBeGreaterThanOrEqual(2);
    const { log, lines } = capture();
    const parsed = z.object({ workflows: z.array(z.unknown()) }).parse(JSON.parse(raw));
    const workflows = parsed.workflows;
    expect(workflows.length).toBe(4);
    for (const definition of workflows) {
      log.debug({ definition }, 'one level');
      log.debug({ run: { definition } }, 'two levels');
      log.debug(
        { req: { headers: { 'x-relay-secret': secrets[0], authorization: 'Bearer t' } } },
        'req',
      );
    }
    const text = lines.join('');
    for (const s of secrets) expect(text).not.toContain(s);
    expect(text).not.toContain('Bearer t');
    expect(text).toContain(REDACTED);
  });

  it('REQ-021: headers of an http node are redacted when a definition is logged', () => {
    const { log, lines } = capture();
    const definition = {
      nodes: [
        { id: 'call', params: { url: 'http://x', headers: { Authorization: 'Bearer up-9' } } },
      ],
    };
    log.debug(definition, 'top level');
    log.debug({ definition }, 'one level');
    log.debug({ run: { definition } }, 'two levels');
    const text = lines.join('');
    expect(text).not.toContain('up-9');
    expect(text).toContain('http://x');
  });
});

describe('error lines to Sentry (REQ-474)', () => {
  it('REQ-474: an error or fatal line with an err goes to the reporter with its message and ids; others do not', () => {
    const got: { err: Error; report: ErrorReport }[] = [];
    const reporter: ErrorReporter = {
      capture: (err, report) => {
        got.push({ err, report });
      },
      flush: () => Promise.resolve(true),
    };
    const lines: string[] = [];
    const out = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString('utf8'));
        done();
      },
    });
    const log = createLogger({ level: 'debug' }, out, reporter).child({ run_id: 'run_7' });
    const err = new Error('boom');
    log.error({ err, step_seq: 2 }, 'checkpoint failed');
    log.fatal(err, 'loop died');
    log.warn({ err }, 'retrying');
    log.error('no error object');
    expect(got.map((g) => g.report.message)).toEqual(['checkpoint failed', 'loop died']);
    expect(got[0]?.err).toBe(err);
    expect(got[0]?.report.fields).toMatchObject({ run_id: 'run_7', step_seq: 2 });
    // The line itself is still written, unchanged.
    expect(lines.filter((l) => l.includes('checkpoint failed'))).toHaveLength(1);
    expect(lines).toHaveLength(4);
  });
});
