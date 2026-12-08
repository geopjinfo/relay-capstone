import { z } from 'zod';
import {
  OTLP_PRESET_ENV_SHAPE,
  otlpPresetIssues,
  otlpPresetTarget,
  type OtlpPreset,
  type OtlpPresetEnv,
} from './otlp-presets.js';

/**
 * The OTLP trace export rows of the api and worker env schemas (REQ-274, D-330). The OTel SDK
 * reads these variables itself, but a value it can't parse only logs to its diag channel, which
 * nothing listens to, and falls back to a default: a typo'd sampler or a broken auth header would
 * boot fine and lose every trace. Both apps parse them here first, so a bad value stops the boot
 * naming the variable. Messages never quote a value: the headers carry the backend's API key.
 */

/** The samplers the SDK builds from OTEL_TRACES_SAMPLER; jaeger_remote and xray need extra packages. */
export const OTEL_SAMPLERS = [
  'always_on',
  'always_off',
  'traceidratio',
  'parentbased_always_on',
  'parentbased_always_off',
  'parentbased_traceidratio',
] as const;
export type OtelSampler = (typeof OTEL_SAMPLERS)[number];

/** RFC 9110 token: what an HTTP header name may hold. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

type Pairs = Readonly<Record<string, string>>;

interface PairRules {
  readonly validKey: (key: string) => boolean;
  readonly validValue: (value: string) => boolean;
  /** The resource detector splits on every `=` and decodes keys too, so it is stricter. */
  readonly strict: boolean;
}

function decode(raw: string): string | null {
  try {
    return decodeURIComponent(raw.trim());
  } catch {
    return null;
  }
}

/**
 * The spec's `key1=value1,key2=value2` list (W3C Baggage octets): entries split on commas, key
 * and value trimmed, values percent-decoded. Returns null on any malformed entry.
 */
function parsePairs(raw: string, rules: PairRules): Pairs | null {
  const out: Record<string, string> = {};
  for (const entry of raw.split(',')) {
    if (entry.trim() === '') continue;
    const parts = entry.split('=');
    if (parts.length < 2 || (rules.strict && parts.length !== 2)) return null;
    const eq = entry.indexOf('=');
    const key = rules.strict ? decode(entry.slice(0, eq)) : entry.slice(0, eq).trim();
    const value = decode(entry.slice(eq + 1));
    if (key === null || value === null || key === '') return null;
    if (!rules.validKey(key) || !rules.validValue(value)) return null;
    out[key] = value;
  }
  return out;
}

const pairList = (rules: PairRules, rule: string) =>
  z.string().transform((raw, ctx) => {
    const pairs = parsePairs(raw, rules);
    if (pairs === null) {
      ctx.issues.push({ code: 'custom', input: '[redacted]', message: rule });
      return z.NEVER;
    }
    return pairs;
  });

/** The SDK treats an empty variable as unset; so do we. */
const unsetIfEmpty = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

/** Jaeger's OTLP port on the same host: where spans go with no endpoint and no preset. */
export const DEFAULT_OTLP_ENDPOINT = 'http://localhost:4318';

export const OTLP_ENV_SHAPE = {
  // Unset means the preset's endpoint, or the default above (REQ-474).
  OTEL_EXPORTER_OTLP_ENDPOINT: unsetIfEmpty(z.url()),
  // Header names are case-insensitive; lower-cased so a later duplicate replaces an earlier one.
  // Values must be what Node's http client sends (visible ASCII, space, tab): anything else
  // throws inside the exporter on every export, where nothing would report it.
  OTEL_EXPORTER_OTLP_HEADERS: unsetIfEmpty(
    pairList(
      {
        validKey: (k) => HEADER_NAME.test(k),
        validValue: (v) => /^[\t\x20-\x7e]*$/.test(v),
        strict: false,
      },
      'must be name=value pairs separated by commas, with token header names and percent-encoded printable ASCII values',
    ).transform((pairs) =>
      Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k.toLowerCase(), v])),
    ),
  ),
  // Per export request; the shutdown flush keeps its own 2 s bound (D-122). Unset leaves the
  // exporter's own default (10 s) and its signal-specific variable.
  OTEL_EXPORTER_OTLP_TIMEOUT: unsetIfEmpty(z.coerce.number().int().min(1_000).max(60_000)),
  OTEL_TRACES_SAMPLER: unsetIfEmpty(z.enum(OTEL_SAMPLERS)).transform(
    (v): OtelSampler => v ?? 'parentbased_always_on',
  ),
  OTEL_TRACES_SAMPLER_ARG: unsetIfEmpty(z.coerce.number().min(0).max(1)),
  // Read by the SDK's resource detection, which drops the whole variable on an entry with a
  // second `=`, an undecodable key, or a key or value over 255 characters: refuse those here.
  OTEL_RESOURCE_ATTRIBUTES: unsetIfEmpty(
    pairList(
      {
        validKey: (k) => k.length <= 255 && !/[\s"\\]/.test(k),
        validValue: (v) => v.length <= 255,
        strict: true,
      },
      'must be key=value pairs separated by commas, one = each, percent-encoded, at most 255 characters each',
    ),
  ),
  // Hosted backend presets (REQ-474, D-1770).
  ...OTLP_PRESET_ENV_SHAPE,
};

export interface OtlpEnv extends OtlpPresetEnv {
  readonly OTEL_EXPORTER_OTLP_ENDPOINT?: string | undefined;
  readonly OTEL_EXPORTER_OTLP_HEADERS?: Pairs | undefined;
  readonly OTEL_EXPORTER_OTLP_TIMEOUT?: number | undefined;
  readonly OTEL_TRACES_SAMPLER: OtelSampler;
  readonly OTEL_TRACES_SAMPLER_ARG?: number | undefined;
}

export interface OtlpExport {
  /** Base URL the exporter appends /v1/traces to. */
  readonly endpoint: string;
  /** The hosted backend preset that chose the endpoint and auth header, or null. */
  readonly preset: OtlpPreset | null;
  /** Sent on every export request; never logged. Null when unset, so the exporter's own env reading stands. */
  readonly headers: Pairs | null;
  readonly timeoutMs: number | null;
  /** Informational: the SDK builds the sampler from the same, validated, variable. */
  readonly sampler: OtelSampler;
  readonly samplerArg: number | null;
}

/** Cross-field rules, in the `{ path, message }` shape both config loaders collect. */
export function otlpIssues(env: OtlpEnv): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] =
    env.OTEL_TRACES_SAMPLER_ARG !== undefined && !env.OTEL_TRACES_SAMPLER.endsWith('traceidratio')
      ? [{ path: 'OTEL_TRACES_SAMPLER_ARG', message: 'is read only with a traceidratio sampler' }]
      : [];
  const presetIssues = otlpPresetIssues(env);
  issues.push(...presetIssues);
  if (env.RELAY_OTLP_PRESET === undefined || presetIssues.length > 0) return issues;
  // Two sources for one endpoint would leave the reader guessing which one wins: refuse it.
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT !== undefined) {
    issues.push({
      path: 'OTEL_EXPORTER_OTLP_ENDPOINT',
      message: 'is set by RELAY_OTLP_PRESET; leave it unset',
    });
  }
  const own = otlpPresetTarget(env)?.headers ?? {};
  for (const name of Object.keys(env.OTEL_EXPORTER_OTLP_HEADERS ?? {})) {
    if (name in own) {
      issues.push({
        path: 'OTEL_EXPORTER_OTLP_HEADERS',
        message: `sets ${name}, which RELAY_OTLP_PRESET sets; leave it out`,
      });
    }
  }
  return issues;
}

/** Call only once otlpIssues is empty. */
export function otlpExportConfig(env: OtlpEnv): OtlpExport {
  const target = otlpPresetTarget(env);
  return {
    endpoint: target?.endpoint ?? env.OTEL_EXPORTER_OTLP_ENDPOINT ?? DEFAULT_OTLP_ENDPOINT,
    preset: target?.preset ?? null,
    // A preset's own header goes with any extra ones (a Honeycomb Classic dataset, say).
    headers:
      target === null
        ? (env.OTEL_EXPORTER_OTLP_HEADERS ?? null)
        : { ...env.OTEL_EXPORTER_OTLP_HEADERS, ...target.headers },
    timeoutMs: env.OTEL_EXPORTER_OTLP_TIMEOUT ?? null,
    sampler: env.OTEL_TRACES_SAMPLER,
    samplerArg: env.OTEL_TRACES_SAMPLER_ARG ?? null,
  };
}

/** The `endpoint` and `export` rows of an app's `otel` config. */
export function otelTarget(env: OtlpEnv): { endpoint: string; export: OtlpExport } {
  const exp = otlpExportConfig(env);
  return { endpoint: exp.endpoint, export: exp };
}
