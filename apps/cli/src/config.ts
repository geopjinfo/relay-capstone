import { z } from 'zod';

// The CLI's environment. Nothing else in apps/cli reads process.env.
const CLI_ENV_SCHEMA = z.object({
  RELAY_URL: z.url().default('http://localhost:8080'),
  RELAY_TOKEN: z.string().min(1).optional(),
});

export interface CliConfig {
  readonly url: string;
  readonly token?: string;
}

/** The config, or a message naming the bad variable. */
export function loadCliConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
):
  | { readonly ok: true; readonly config: CliConfig }
  | { readonly ok: false; readonly message: string } {
  const parsed = CLI_ENV_SCHEMA.safeParse(env);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      message: `${issue?.path.join('.') ?? 'env'}: ${issue?.message ?? 'invalid'}`,
    };
  }
  const { RELAY_URL, RELAY_TOKEN } = parsed.data;
  return {
    ok: true,
    config: { url: RELAY_URL, ...(RELAY_TOKEN === undefined ? {} : { token: RELAY_TOKEN }) },
  };
}
