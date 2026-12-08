import { z } from 'zod';

/**
 * OTLP export presets (REQ-474, D-1770): one variable names a hosted backend, and the api and
 * worker build its endpoint and auth header instead of the operator hand-writing them in
 * OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS. A preset only shapes where spans
 * go; nothing is exported unless OTEL_ENABLED=true. Messages never quote RELAY_OTLP_PRESET_KEY.
 */

export const OTLP_PRESETS = ['datadog', 'grafana', 'honeycomb'] as const;
export type OtlpPreset = (typeof OTLP_PRESETS)[number];

/** Datadog's DD_SITE values that run the agentless OTLP intake at `otlp.<site>`. */
export const DATADOG_SITES = [
  'datadoghq.com',
  'us3.datadoghq.com',
  'us5.datadoghq.com',
  'datadoghq.eu',
  'ap1.datadoghq.com',
  'ap2.datadoghq.com',
  'uk1.datadoghq.com',
] as const;

const HONEYCOMB_HOSTS = { us: 'api.honeycomb.io', eu: 'api.eu1.honeycomb.io' } as const;
type HoneycombRegion = keyof typeof HONEYCOMB_HOSTS;

const unsetIfEmpty = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

/** What a header value may hold, minus spaces and commas, so the key can't smuggle a second pair. */
const KEY = /^[\x21-\x2b\x2d-\x7e]{1,512}$/;

export const OTLP_PRESET_ENV_SHAPE = {
  RELAY_OTLP_PRESET: unsetIfEmpty(z.enum(OTLP_PRESETS)),
  // The backend's ingest secret: Datadog API key, Honeycomb ingest key, Grafana access token.
  RELAY_OTLP_PRESET_KEY: unsetIfEmpty(
    z.string().transform((v, ctx) => {
      if (KEY.test(v)) return v;
      ctx.issues.push({
        code: 'custom',
        input: '[redacted]',
        message: 'must be 1 to 512 printable ASCII characters with no space or comma',
      });
      return z.NEVER;
    }),
  ),
  // Datadog: a DD_SITE value (default datadoghq.com). Honeycomb: us or eu (default us).
  RELAY_OTLP_PRESET_REGION: unsetIfEmpty(z.string().trim()),
  // Grafana Cloud only: the stack's OTLP endpoint and instance id, from its OpenTelemetry tile.
  RELAY_OTLP_PRESET_ENDPOINT: unsetIfEmpty(z.url()),
  RELAY_OTLP_PRESET_INSTANCE: unsetIfEmpty(
    z
      .string()
      .trim()
      .regex(/^\d{1,20}$/, 'must be the numeric Grafana Cloud instance id'),
  ),
};

export interface OtlpPresetEnv {
  readonly RELAY_OTLP_PRESET?: OtlpPreset | undefined;
  readonly RELAY_OTLP_PRESET_KEY?: string | undefined;
  readonly RELAY_OTLP_PRESET_REGION?: string | undefined;
  readonly RELAY_OTLP_PRESET_ENDPOINT?: string | undefined;
  readonly RELAY_OTLP_PRESET_INSTANCE?: string | undefined;
}

export interface OtlpPresetTarget {
  readonly preset: OtlpPreset;
  /** Base URL; the exporter appends /v1/traces. */
  readonly endpoint: string;
  /** Lower-cased names; holds the key, so never log it. */
  readonly headers: Readonly<Record<string, string>>;
}

type Issue = { path: string; message: string };

const FIELDS = [
  'RELAY_OTLP_PRESET_KEY',
  'RELAY_OTLP_PRESET_REGION',
  'RELAY_OTLP_PRESET_ENDPOINT',
  'RELAY_OTLP_PRESET_INSTANCE',
] as const;

/** Which preset fields each preset reads; any other one set is refused, so a typo isn't silent. */
const READS: Record<OtlpPreset, readonly (typeof FIELDS)[number][]> = {
  datadog: ['RELAY_OTLP_PRESET_KEY', 'RELAY_OTLP_PRESET_REGION'],
  honeycomb: ['RELAY_OTLP_PRESET_KEY', 'RELAY_OTLP_PRESET_REGION'],
  grafana: ['RELAY_OTLP_PRESET_KEY', 'RELAY_OTLP_PRESET_ENDPOINT', 'RELAY_OTLP_PRESET_INSTANCE'],
};

const isDatadogSite = (v: string): v is (typeof DATADOG_SITES)[number] =>
  DATADOG_SITES.some((site) => site === v);
// Not `in`: that also matches `constructor` and the other Object.prototype names.
const isHoneycombRegion = (v: string): v is HoneycombRegion => v === 'us' || v === 'eu';

/** Grafana Cloud's OTLP gateways live under grafana.net and only take https. */
function grafanaEndpointIssue(raw: string): string | null {
  const url = new URL(raw);
  if (url.protocol !== 'https:') return 'must be an https URL';
  if (!url.hostname.endsWith('.grafana.net')) return 'must be a Grafana Cloud host (*.grafana.net)';
  if (url.username !== '' || url.password !== '') return 'must not carry credentials';
  if (url.search !== '' || url.hash !== '') return 'must not carry a query or fragment';
  // The exporter appends /v1/traces itself; a pasted full URL would 404 with nobody told.
  if (/\/v1\/traces\/*$/.test(url.pathname)) return 'must be the base URL, without /v1/traces';
  return null;
}

/** Cross-field rules for the preset variables, in the loaders' `{ path, message }` shape. */
export function otlpPresetIssues(env: OtlpPresetEnv): Issue[] {
  const preset = env.RELAY_OTLP_PRESET;
  if (preset === undefined) {
    return FIELDS.filter((f) => env[f] !== undefined).map((path) => ({
      path,
      message: 'is read only with RELAY_OTLP_PRESET',
    }));
  }
  const reads = READS[preset];
  const issues: Issue[] = FIELDS.filter((f) => env[f] !== undefined && !reads.includes(f)).map(
    (path) => ({ path, message: `is not read with RELAY_OTLP_PRESET=${preset}` }),
  );
  if (env.RELAY_OTLP_PRESET_KEY === undefined) {
    issues.push({
      path: 'RELAY_OTLP_PRESET_KEY',
      message: `is required with RELAY_OTLP_PRESET=${preset}`,
    });
  }
  const region = env.RELAY_OTLP_PRESET_REGION;
  if (preset === 'datadog' && region !== undefined && !isDatadogSite(region)) {
    issues.push({
      path: 'RELAY_OTLP_PRESET_REGION',
      message: `must be one of ${DATADOG_SITES.join(', ')}`,
    });
  }
  if (preset === 'honeycomb' && region !== undefined && !isHoneycombRegion(region)) {
    issues.push({ path: 'RELAY_OTLP_PRESET_REGION', message: 'must be us or eu' });
  }
  if (preset === 'grafana') {
    for (const path of ['RELAY_OTLP_PRESET_ENDPOINT', 'RELAY_OTLP_PRESET_INSTANCE'] as const) {
      if (env[path] === undefined) {
        issues.push({ path, message: 'is required with RELAY_OTLP_PRESET=grafana' });
      }
    }
    const endpoint = env.RELAY_OTLP_PRESET_ENDPOINT;
    const bad = endpoint === undefined ? null : grafanaEndpointIssue(endpoint);
    if (bad !== null) issues.push({ path: 'RELAY_OTLP_PRESET_ENDPOINT', message: bad });
  }
  return issues;
}

/** The preset's endpoint and auth header; null with no preset. Call only once the issues are empty. */
export function otlpPresetTarget(env: OtlpPresetEnv): OtlpPresetTarget | null {
  const preset = env.RELAY_OTLP_PRESET;
  const key = env.RELAY_OTLP_PRESET_KEY;
  if (preset === undefined || key === undefined) return null;
  const region = env.RELAY_OTLP_PRESET_REGION;
  switch (preset) {
    case 'datadog': {
      const site = region !== undefined && isDatadogSite(region) ? region : 'datadoghq.com';
      return { preset, endpoint: `https://otlp.${site}`, headers: { 'dd-api-key': key } };
    }
    case 'honeycomb': {
      const host =
        HONEYCOMB_HOSTS[region !== undefined && isHoneycombRegion(region) ? region : 'us'];
      return { preset, endpoint: `https://${host}`, headers: { 'x-honeycomb-team': key } };
    }
    case 'grafana': {
      const endpoint = env.RELAY_OTLP_PRESET_ENDPOINT;
      const instance = env.RELAY_OTLP_PRESET_INSTANCE;
      if (endpoint === undefined || instance === undefined) return null;
      const basic = Buffer.from(`${instance}:${key}`).toString('base64');
      return {
        preset,
        endpoint: endpoint.replace(/\/+$/, ''),
        headers: { authorization: `Basic ${basic}` },
      };
    }
  }
}
