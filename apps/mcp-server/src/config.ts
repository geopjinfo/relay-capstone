import { z } from 'zod';

// REQ-134, REQ-471: the server's whole env, checked once at start. A bad value stops it with the
// variable's name, never its value, because one of them is a credential.
export const ID = /^[A-Za-z0-9_-]{1,64}$/;
// A REQ-212 key's shape. Only a key is accepted, so the demo token, which can approve, can't be
// handed to the server by mistake (REQ-132).
const API_KEY = /^rly_(live|test)_[0-9A-Za-z]{36}$/;

const origin = (name: string) =>
  z
    .url({ protocol: /^https?$/ })
    .refine((v) => {
      const u = new URL(v);
      return (u.pathname === '/' || u.pathname === '') && u.search === '' && u.hash === '';
    }, `${name} must be an origin with no path, query or fragment`)
    // The key goes in every request, so it crosses a network only over TLS.
    .refine((v) => {
      const u = new URL(v);
      return u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    }, `${name} must use https unless it is loopback`)
    .transform((v) => new URL(v).origin);

const Env = z.object({
  RELAY_API_URL: origin('RELAY_API_URL').default('http://localhost:8080'),
  RELAY_API_KEY: z
    .string()
    .regex(API_KEY, 'RELAY_API_KEY must be a Relay API key (rly_live_ or rly_test_)'),
  RELAY_CONSOLE_URL: z
    .url({ protocol: /^https?$/ })
    .refine((v) => new URL(v).hash === '', 'RELAY_CONSOLE_URL must not have a fragment')
    .optional(),
  MCP_WORKFLOW_ALLOWLIST: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
    )
    .refine(
      (ids) => ids.every((id) => ID.test(id)),
      'MCP_WORKFLOW_ALLOWLIST must be comma-separated workflow ids',
    ),
  MCP_HTTP_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
});

export interface McpServerConfig {
  readonly apiUrl: string;
  readonly apiKey: string;
  /** The console's base, `#/runs/{id}` appended for a run waiting on a person. */
  readonly consoleUrl: string | undefined;
  /** Empty means every published workflow. */
  readonly workflowAllowlist: readonly string[];
  readonly httpTimeoutMs: number;
}

export class ConfigError extends Error {}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): McpServerConfig {
  const parsed = Env.safeParse({
    RELAY_API_URL: env['RELAY_API_URL'] === '' ? undefined : env['RELAY_API_URL'],
    RELAY_API_KEY: env['RELAY_API_KEY'],
    RELAY_CONSOLE_URL: env['RELAY_CONSOLE_URL'] === '' ? undefined : env['RELAY_CONSOLE_URL'],
    MCP_WORKFLOW_ALLOWLIST: env['MCP_WORKFLOW_ALLOWLIST'],
    MCP_HTTP_TIMEOUT_MS: env['MCP_HTTP_TIMEOUT_MS'] === '' ? undefined : env['MCP_HTTP_TIMEOUT_MS'],
  });
  if (!parsed.success) {
    // Names and rules only: zod's issue text never echoes the input here, but the path is enough.
    const names = parsed.error.issues.map((i) => `${String(i.path[0] ?? 'env')}: ${i.message}`);
    throw new ConfigError(`invalid MCP server config: ${names.join('; ')}`);
  }
  const e = parsed.data;
  return {
    apiUrl: e.RELAY_API_URL,
    apiKey: e.RELAY_API_KEY,
    consoleUrl: e.RELAY_CONSOLE_URL,
    workflowAllowlist: e.MCP_WORKFLOW_ALLOWLIST,
    httpTimeoutMs: e.MCP_HTTP_TIMEOUT_MS,
  };
}

/** The running process's config; main.ts reads env only through here. */
export const loadProcessConfig = (): McpServerConfig => loadConfig(process.env);
