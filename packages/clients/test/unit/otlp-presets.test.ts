import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { OTLP_ENV_SHAPE, otlpExportConfig, otlpIssues } from '../../src/telemetry/otlp-env.js';

const SCHEMA = z.object(OTLP_ENV_SHAPE);
const KEY = 'k3y-0f-the-backend';

/** Parses, then runs the cross-field rules; the issues come back as `path: message`. */
function load(env: Record<string, string>) {
  const res = SCHEMA.safeParse(env);
  if (!res.success) {
    return {
      issues: res.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      text: JSON.stringify(res.error.issues),
      config: null,
    };
  }
  const issues = otlpIssues(res.data);
  return {
    issues: issues.map((i) => `${i.path}: ${i.message}`),
    text: JSON.stringify(issues),
    config: issues.length === 0 ? otlpExportConfig(res.data) : null,
  };
}

describe('OTLP export presets (REQ-474)', () => {
  it('REQ-474: no preset keeps the endpoint variable, or Jaeger on localhost when unset', () => {
    expect(load({}).config).toMatchObject({ endpoint: 'http://localhost:4318', preset: null });
    expect(
      load({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example:4318' }).config,
    ).toMatchObject({
      endpoint: 'https://collector.example:4318',
      preset: null,
      headers: null,
    });
  });

  it('REQ-474: datadog sends to the site’s OTLP intake with dd-api-key', () => {
    expect(load({ RELAY_OTLP_PRESET: 'datadog', RELAY_OTLP_PRESET_KEY: KEY }).config).toMatchObject(
      {
        endpoint: 'https://otlp.datadoghq.com',
        preset: 'datadog',
        headers: { 'dd-api-key': KEY },
      },
    );
    expect(
      load({
        RELAY_OTLP_PRESET: 'datadog',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_REGION: 'datadoghq.eu',
      }).config?.endpoint,
    ).toBe('https://otlp.datadoghq.eu');
  });

  it.each([
    'us3.datadoghq.com',
    'us5.datadoghq.com',
    'ap1.datadoghq.com',
    'ap2.datadoghq.com',
    'uk1.datadoghq.com',
  ])('REQ-474: datadog site %s maps to otlp.<site>', (site) => {
    expect(
      load({
        RELAY_OTLP_PRESET: 'datadog',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_REGION: site,
      }).config?.endpoint,
    ).toBe(`https://otlp.${site}`);
  });

  it('REQ-474: the timeout and sampler still apply under a preset', () => {
    expect(
      load({
        RELAY_OTLP_PRESET: 'datadog',
        RELAY_OTLP_PRESET_KEY: KEY,
        OTEL_EXPORTER_OTLP_TIMEOUT: '5000',
        OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
        OTEL_TRACES_SAMPLER_ARG: '0.1',
      }).config,
    ).toMatchObject({ timeoutMs: 5_000, sampler: 'parentbased_traceidratio', samplerArg: 0.1 });
  });

  it('REQ-474: honeycomb picks the US or EU host and sends x-honeycomb-team', () => {
    expect(
      load({ RELAY_OTLP_PRESET: 'honeycomb', RELAY_OTLP_PRESET_KEY: KEY }).config,
    ).toMatchObject({
      endpoint: 'https://api.honeycomb.io',
      headers: { 'x-honeycomb-team': KEY },
    });
    expect(
      load({
        RELAY_OTLP_PRESET: 'honeycomb',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_REGION: 'eu',
      }).config?.endpoint,
    ).toBe('https://api.eu1.honeycomb.io');
  });

  it('REQ-474: grafana sends Basic instance:token to the stack’s gateway, trailing slash dropped', () => {
    const config = load({
      RELAY_OTLP_PRESET: 'grafana',
      RELAY_OTLP_PRESET_KEY: KEY,
      RELAY_OTLP_PRESET_ENDPOINT: 'https://otlp-gateway-prod-eu-west-2.grafana.net/otlp/',
      RELAY_OTLP_PRESET_INSTANCE: '123456',
    }).config;
    expect(config).toEqual(
      expect.objectContaining({
        endpoint: 'https://otlp-gateway-prod-eu-west-2.grafana.net/otlp',
        preset: 'grafana',
        headers: { authorization: `Basic ${Buffer.from(`123456:${KEY}`).toString('base64')}` },
      }),
    );
  });

  it('REQ-474: extra headers ride along with the preset’s own', () => {
    expect(
      load({
        RELAY_OTLP_PRESET: 'honeycomb',
        RELAY_OTLP_PRESET_KEY: KEY,
        OTEL_EXPORTER_OTLP_HEADERS: 'x-honeycomb-dataset=relay',
      }).config?.headers,
    ).toEqual({ 'x-honeycomb-team': KEY, 'x-honeycomb-dataset': 'relay' });
  });

  it.each<[Record<string, string>, string]>([
    [{ RELAY_OTLP_PRESET_KEY: KEY }, 'RELAY_OTLP_PRESET_KEY: is read only with RELAY_OTLP_PRESET'],
    [
      { RELAY_OTLP_PRESET: 'datadog' },
      'RELAY_OTLP_PRESET_KEY: is required with RELAY_OTLP_PRESET=datadog',
    ],
    [
      { RELAY_OTLP_PRESET: 'datadog', RELAY_OTLP_PRESET_KEY: KEY, RELAY_OTLP_PRESET_REGION: 'us1' },
      'RELAY_OTLP_PRESET_REGION: must be one of',
    ],
    [
      {
        RELAY_OTLP_PRESET: 'honeycomb',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_REGION: 'ap',
      },
      'RELAY_OTLP_PRESET_REGION: must be us or eu',
    ],
    [
      {
        RELAY_OTLP_PRESET: 'honeycomb',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_INSTANCE: '1',
      },
      'RELAY_OTLP_PRESET_INSTANCE: is not read with RELAY_OTLP_PRESET=honeycomb',
    ],
    [
      { RELAY_OTLP_PRESET: 'grafana', RELAY_OTLP_PRESET_KEY: KEY, RELAY_OTLP_PRESET_INSTANCE: '1' },
      'RELAY_OTLP_PRESET_ENDPOINT: is required with RELAY_OTLP_PRESET=grafana',
    ],
    [
      {
        RELAY_OTLP_PRESET: 'grafana',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_INSTANCE: '1',
        RELAY_OTLP_PRESET_ENDPOINT: 'https://otlp.attacker.example/otlp',
      },
      'RELAY_OTLP_PRESET_ENDPOINT: must be a Grafana Cloud host (*.grafana.net)',
    ],
    [
      {
        RELAY_OTLP_PRESET: 'grafana',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_INSTANCE: '1',
        RELAY_OTLP_PRESET_ENDPOINT: 'http://otlp-gateway-prod-us-east-0.grafana.net/otlp',
      },
      'RELAY_OTLP_PRESET_ENDPOINT: must be an https URL',
    ],
    [
      {
        RELAY_OTLP_PRESET: 'grafana',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_INSTANCE: 'abc',
      },
      'RELAY_OTLP_PRESET_INSTANCE: must be the numeric Grafana Cloud instance id',
    ],
    [
      {
        RELAY_OTLP_PRESET: 'datadog',
        RELAY_OTLP_PRESET_KEY: KEY,
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
      },
      'OTEL_EXPORTER_OTLP_ENDPOINT: is set by RELAY_OTLP_PRESET; leave it unset',
    ],
    [
      {
        RELAY_OTLP_PRESET: 'datadog',
        RELAY_OTLP_PRESET_KEY: KEY,
        OTEL_EXPORTER_OTLP_HEADERS: 'DD-API-KEY=other',
      },
      'OTEL_EXPORTER_OTLP_HEADERS: sets dd-api-key, which RELAY_OTLP_PRESET sets; leave it out',
    ],
    [
      {
        RELAY_OTLP_PRESET: 'honeycomb',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_REGION: 'constructor',
      },
      'RELAY_OTLP_PRESET_REGION: must be us or eu',
    ],
    ...[
      ['https://u:p@otlp-gateway-prod-us-east-0.grafana.net/otlp', 'must not carry credentials'],
      [
        'https://otlp-gateway-prod-us-east-0.grafana.net/otlp?x=1',
        'must not carry a query or fragment',
      ],
      [
        'https://otlp-gateway-prod-us-east-0.grafana.net/otlp#x',
        'must not carry a query or fragment',
      ],
      [
        'https://otlp-gateway-prod-us-east-0.grafana.net/otlp/v1/traces',
        'must be the base URL, without /v1/traces',
      ],
    ].map(([endpoint = '', message = '']): [Record<string, string>, string] => [
      {
        RELAY_OTLP_PRESET: 'grafana',
        RELAY_OTLP_PRESET_KEY: KEY,
        RELAY_OTLP_PRESET_INSTANCE: '1',
        RELAY_OTLP_PRESET_ENDPOINT: endpoint,
      },
      `RELAY_OTLP_PRESET_ENDPOINT: ${message}`,
    ]),
    [{ RELAY_OTLP_PRESET: 'newrelic' }, 'RELAY_OTLP_PRESET: '],
  ])('REQ-474: refuses a half or mixed preset at boot (%o)', (env, issue) => {
    const res = load(env);
    expect(res.config).toBeNull();
    expect(res.issues.some((i) => i.startsWith(issue))).toBe(true);
  });

  it('REQ-474: a bad key is refused without quoting it', () => {
    for (const bad of ['has space', ' lead', 'a,b', 'x'.repeat(513), 'tab\tin']) {
      const res = load({ RELAY_OTLP_PRESET: 'datadog', RELAY_OTLP_PRESET_KEY: bad });
      expect(res.issues[0]).toMatch(/^RELAY_OTLP_PRESET_KEY: /);
      expect(res.text).not.toContain(bad);
    }
    // No issue message quotes a valid key either.
    const res = load({
      RELAY_OTLP_PRESET: 'datadog',
      RELAY_OTLP_PRESET_KEY: KEY,
      OTEL_EXPORTER_OTLP_HEADERS: `dd-api-key=${KEY}`,
    });
    expect(res.issues).not.toEqual([]);
    expect(res.text).not.toContain(KEY);
  });

  it('REQ-474: an empty variable counts as unset, like the SDK’s own', () => {
    const res = load({
      RELAY_OTLP_PRESET: '',
      RELAY_OTLP_PRESET_KEY: '',
      RELAY_OTLP_PRESET_REGION: '',
      RELAY_OTLP_PRESET_ENDPOINT: '',
      RELAY_OTLP_PRESET_INSTANCE: '',
      OTEL_EXPORTER_OTLP_ENDPOINT: '',
    });
    expect(res.issues).toEqual([]);
    expect(res.config?.endpoint).toBe('http://localhost:4318');
  });
});
