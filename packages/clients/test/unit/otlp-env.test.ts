import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { OTLP_ENV_SHAPE, otlpExportConfig, otlpIssues } from '../../src/telemetry/otlp-env.js';

const SCHEMA = z.object(OTLP_ENV_SHAPE);

function parse(env: Record<string, string>) {
  const res = SCHEMA.safeParse(env);
  if (!res.success) {
    return { ok: false as const, issues: res.error.issues.map((i) => i.path.join('.')), raw: res };
  }
  return { ok: true as const, data: res.data };
}

describe('OTLP export env (REQ-274)', () => {
  it('REQ-274: unset keeps today’s behaviour: the exporter reads its own env, parent-based sampling', () => {
    const res = parse({});
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(otlpIssues(res.data)).toEqual([]);
    expect(otlpExportConfig(res.data)).toEqual({
      endpoint: 'http://localhost:4318',
      preset: null,
      headers: null,
      timeoutMs: null,
      sampler: 'parentbased_always_on',
      samplerArg: null,
    });
    // The SDK treats an empty variable as unset, so an empty line in an env file does too.
    const empty = parse({
      OTEL_EXPORTER_OTLP_HEADERS: '',
      OTEL_EXPORTER_OTLP_TIMEOUT: '',
      OTEL_TRACES_SAMPLER: '',
      OTEL_TRACES_SAMPLER_ARG: '',
      OTEL_RESOURCE_ATTRIBUTES: '',
    });
    expect(empty.ok && otlpIssues(empty.data)).toEqual([]);
    expect(empty.ok && otlpExportConfig(empty.data)).toEqual(otlpExportConfig(res.data));
  });

  it('REQ-274: parses W3C-baggage-style headers, trimming and percent-decoding values', () => {
    const res = parse({
      OTEL_EXPORTER_OTLP_HEADERS:
        ' x-honeycomb-team = abc123 ,Authorization=Basic%20dXNlcjpwYXNz,x-sig=a=b==',
      OTEL_EXPORTER_OTLP_TIMEOUT: '5000',
      OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
      OTEL_TRACES_SAMPLER_ARG: '0.25',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(otlpIssues(res.data)).toEqual([]);
    expect(otlpExportConfig(res.data)).toEqual({
      endpoint: 'http://localhost:4318',
      preset: null,
      headers: {
        'x-honeycomb-team': 'abc123',
        authorization: 'Basic dXNlcjpwYXNz',
        'x-sig': 'a=b==',
      },
      timeoutMs: 5_000,
      sampler: 'parentbased_traceidratio',
      samplerArg: 0.25,
    });
  });

  it.each([
    ['OTEL_EXPORTER_OTLP_HEADERS', 'no-equals-sign'],
    ['OTEL_EXPORTER_OTLP_HEADERS', 'bad header=1'],
    ['OTEL_EXPORTER_OTLP_HEADERS', 'x-a=%0d%0aInjected: 1'],
    ['OTEL_EXPORTER_OTLP_HEADERS', 'x-a=%zz'],
    ['OTEL_EXPORTER_OTLP_HEADERS', 'x-a=%01abc'],
    ['OTEL_EXPORTER_OTLP_HEADERS', 'x-a=%E2%82%AC'],
    ['OTEL_EXPORTER_OTLP_TIMEOUT', '50'],
    ['OTEL_EXPORTER_OTLP_TIMEOUT', 'soon'],
    ['OTEL_TRACES_SAMPLER', 'jaeger_remote'],
    ['OTEL_TRACES_SAMPLER_ARG', '1.5'],
    ['OTEL_RESOURCE_ATTRIBUTES', '=no-key'],
    ['OTEL_RESOURCE_ATTRIBUTES', 'service.namespace=%zz'],
    ['OTEL_RESOURCE_ATTRIBUTES', 'k=a=b'],
    ['OTEL_RESOURCE_ATTRIBUTES', '%zz=1'],
    ['OTEL_RESOURCE_ATTRIBUTES', `k=${'v'.repeat(256)}`],
  ])('REQ-274: refuses %s=%s at boot, naming the variable', (name, value) => {
    const res = parse({ [name]: value });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.issues).toEqual([name]);
  });

  it('REQ-274: an error message never quotes the value, which can hold an API key', () => {
    const res = SCHEMA.safeParse({ OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=sk-secret-1,broken' });
    expect(res.success).toBe(false);
    expect(JSON.stringify(res.error?.issues)).not.toContain('sk-secret-1');
  });

  it('REQ-274: a sampler arg only goes with a ratio sampler', () => {
    const res = parse({ OTEL_TRACES_SAMPLER: 'always_on', OTEL_TRACES_SAMPLER_ARG: '0.5' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(otlpIssues(res.data)).toEqual([
      { path: 'OTEL_TRACES_SAMPLER_ARG', message: 'is read only with a traceidratio sampler' },
    ]);
  });

  it('REQ-274: accepts resource attributes the SDK will read', () => {
    const res = parse({
      OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment.name=staging,service.namespace=relay',
    });
    expect(res.ok).toBe(true);
  });
});
