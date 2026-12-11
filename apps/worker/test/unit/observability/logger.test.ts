import { Writable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { ErrorReport, ErrorReporter } from '@relay/clients';
import { describe, expect, it } from 'vitest';
import { withLogFields } from '../../../src/observability/log-context.js';
import { createLogger, type Logger } from '../../../src/observability/logger.js';
import { REDACTED } from '../../../src/observability/logger.js';

const LINE = z.record(z.string(), z.unknown());
const SEEDS = z.object({
  workflows: z.array(z.looseObject({ trigger: z.looseObject({ secret: z.string().optional() }) })),
});

const SEEDS_URL = new URL('../../../../../pack/data/seed_workflows.json', import.meta.url);

function capture(): { logger: Logger; raw: string[] } {
  const raw: string[] = [];
  const logger = createLogger(
    { level: 'debug', workerId: 'w-1' },
    { write: (chunk: string) => void raw.push(chunk) },
  );
  return { logger, raw };
}

describe('worker logger', () => {
  it('REQ-021: seed definitions logged two levels deep at debug leak no secret', () => {
    const { logger, raw } = capture();
    const seeds = SEEDS.parse(JSON.parse(readFileSync(SEEDS_URL, 'utf8')));
    const secrets = seeds.workflows.flatMap((w) =>
      w.trigger.secret === undefined ? [] : [w.trigger.secret],
    );
    expect(secrets.length).toBeGreaterThan(0);
    for (const definition of seeds.workflows) {
      logger.debug({ definition }, 'one level');
      logger.debug({ run: { definition } }, 'two levels');
      logger.debug({ run: { snapshot: definition } }, 'snapshot');
    }
    const out = raw.join('');
    for (const secret of secrets) expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
  });

  it('REQ-021: the AI key, credential headers and the database password are redacted', () => {
    const { logger, raw } = capture();
    logger.info({
      ai: { apiKey: 'sk-b' },
      request: { headers: { authorization: 'Bearer tok-a', 'x-relay-secret': 'whsec-a' } },
      database: { password: 'pw-a' },
    });
    const out = raw.join('');
    for (const s of ['sk-b', 'tok-a', 'whsec-a', 'pw-a']) expect(out).not.toContain(s);
  });

  it('REQ-021: http node headers and a visitor model key are redacted', () => {
    const { logger, raw } = capture();
    const definition = {
      nodes: [{ id: 'call', type: 'http_request', params: { headers: { 'x-api-key': 'hdr-a' } } }],
    };
    logger.info({ definition }, 'one level');
    logger.info({ run: { definition } }, 'two levels');
    logger.info({ providerKey: 'pk-a', headers: { 'x-relay-provider-key': 'pk-b' } }, 'key');
    const out = raw.join('');
    for (const s of ['hdr-a', 'pk-a', 'pk-b']) expect(out).not.toContain(s);
  });

  it('REQ-027: ambient fields fill in only what the logger and the call leave out', () => {
    const { logger, raw } = capture();
    withLogFields({ run_id: 'run_a', trace_id: 't1' }, () => {
      withLogFields({ step_seq: 2 }, () => {
        logger.child({ run_id: 'run_bound' }).info({ trace_id: 't-call' }, 'nested');
      });
      logger.info('outer');
    });
    logger.info('outside');
    const [nested, outer, outside] = raw.map((r) => LINE.parse(JSON.parse(r)));
    expect(nested).toMatchObject({ run_id: 'run_bound', trace_id: 't-call', step_seq: 2 });
    expect(raw[0]?.split('"run_id":').length).toBe(2);
    expect(raw[0]?.split('"trace_id":').length).toBe(2);
    expect(outer).toMatchObject({ run_id: 'run_a', trace_id: 't1' });
    expect(outer).not.toHaveProperty('step_seq');
    expect(outside).not.toHaveProperty('run_id');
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
    const log = createLogger({ level: 'debug', workerId: 'w1' }, out, reporter).child({
      run_id: 'run_7',
    });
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

  it('REQ-474: ambient run ids reach the report, and a reporter that throws never costs the line', () => {
    const got: ErrorReport[] = [];
    const lines: string[] = [];
    const out = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString('utf8'));
        done();
      },
    });
    const log = createLogger({ level: 'debug', workerId: 'w1' }, out, {
      capture: (_err, report) => {
        got.push(report);
      },
      flush: () => Promise.resolve(true),
    });
    withLogFields({ run_id: 'run_als', trace_id: 'trace_als' }, () => {
      log.error({ err: new Error('x') }, 'claim failed');
    });
    expect(got[0]?.fields).toMatchObject({ run_id: 'run_als', trace_id: 'trace_als' });
    const broken = createLogger({ level: 'debug', workerId: 'w1' }, out, {
      capture: () => {
        throw new Error('reporter down');
      },
      flush: () => Promise.resolve(true),
    });
    expect(() => {
      broken.error({ err: new Error('x') }, 'still logged');
    }).not.toThrow();
    expect(lines.some((l) => l.includes('still logged'))).toBe(true);
  });
});
