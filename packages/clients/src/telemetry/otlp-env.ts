import { z } from 'zod';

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

/**
 * The spec's `key1=value1,key2=value2` list (W3C Baggage octets): entries split on commas, key
 * and value trimmed, values percent-decoded. Returns null on any malformed entry.
 */
function parsePairs(raw: string, validKey: (key: string) => boolean): Pairs | null {
  const out: Record<string, string> = {};
  for (const entry of raw.split(',')) {
    if (entry.trim() === '') continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) return null;
    const key = entry.slice(0, eq).trim();
    let value: string;
    try {
      value = decodeURIComponent(entry.slice(eq + 1).trim());
    } catch {
      return null;
    }
    // A decoded CR, LF or NUL in a header value would split the request (header injection).
    if (!validKey(key) || /[\0\r\n]/.test(value)) return null;
    out[key] = value;
  }
  return out;
}

const pairList = (validKey: (key: string) => boolean, rule: string) =>
  z.string().transform((raw, ctx) => {
    const pairs = parsePairs(raw, validKey);
    if (pairs === null) {
      ctx.issues.push({ code: 'custom', input: '[redacted]', message: rule });
      return z.NEVER;
    }
    return pairs;
  });

export const OTLP_ENV_SHAPE = {
  // Header names are case-insensitive; lower-cased so a later duplicate replaces an earlier one.
  OTEL_EXPORTER_OTLP_HEADERS: pairList(
    (k) => HEADER_NAME.test(k),
    'must be name=value pairs separated by commas, with token header names and percent-encoded values',
  )
    .transform((pairs) =>
      Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k.toLowerCase(), v])),
    )
    .optional(),
  // Per export request; the shutdown flush keeps its own 2 s bound (D-122).
  OTEL_EXPORTER_OTLP_TIMEOUT: z.coerce.number().int().min(1_000).max(60_000).default(10_000),
  OTEL_TRACES_SAMPLER: z.enum(OTEL_SAMPLERS).default('parentbased_always_on'),
  OTEL_TRACES_SAMPLER_ARG: z.coerce.number().min(0).max(1).optional(),
  // Read by the SDK's resource detection; parsed here only so a malformed list fails the boot.
  OTEL_RESOURCE_ATTRIBUTES: pairList(
    (k) => k.length > 0 && !/[\s"\\]/.test(k),
    'must be key=value pairs separated by commas, with percent-encoded values',
  ).optional(),
};

export interface OtlpEnv {
  readonly OTEL_EXPORTER_OTLP_HEADERS?: Pairs | undefined;
  readonly OTEL_EXPORTER_OTLP_TIMEOUT: number;
  readonly OTEL_TRACES_SAMPLER: OtelSampler;
  readonly OTEL_TRACES_SAMPLER_ARG?: number | undefined;
}

export interface OtlpExport {
  /** Sent on every export request; never logged. */
  readonly headers: Pairs;
  readonly timeoutMs: number;
  /** Informational: the SDK builds the sampler from the same, validated, variable. */
  readonly sampler: OtelSampler;
  readonly samplerArg: number | null;
}

/** Cross-field rules, in the `{ path, message }` shape both config loaders collect. */
export function otlpIssues(env: OtlpEnv): { path: string; message: string }[] {
  return env.OTEL_TRACES_SAMPLER_ARG !== undefined &&
    !env.OTEL_TRACES_SAMPLER.endsWith('traceidratio')
    ? [{ path: 'OTEL_TRACES_SAMPLER_ARG', message: 'is read only with a traceidratio sampler' }]
    : [];
}

export function otlpExportConfig(env: OtlpEnv): OtlpExport {
  return {
    headers: env.OTEL_EXPORTER_OTLP_HEADERS ?? {},
    timeoutMs: env.OTEL_EXPORTER_OTLP_TIMEOUT,
    sampler: env.OTEL_TRACES_SAMPLER,
    samplerArg: env.OTEL_TRACES_SAMPLER_ARG ?? null,
  };
}
