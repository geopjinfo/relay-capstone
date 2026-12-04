import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

// The CLI's environment. Nothing else in apps/cli reads process.env.
const CLI_ENV_SCHEMA = z.object({
  RELAY_URL: z.url().optional(),
  RELAY_TOKEN: z.string().min(1).optional(),
  XDG_CONFIG_HOME: z.string().min(1).optional(),
});

/** What `relay login` saves (REQ-502). */
export const SAVED_LOGIN = z.strictObject({ url: z.url(), token: z.string().min(1) });
export type SavedLogin = z.infer<typeof SAVED_LOGIN>;

const DEFAULT_URL = 'http://localhost:8080';

export interface CliConfig {
  readonly url: string;
  readonly token?: string;
  /** Where `relay login` writes and `relay logout` deletes. */
  readonly loginFile: string;
}

export function loginFilePath(xdgConfigHome: string | undefined): string {
  return join(xdgConfigHome ?? join(homedir(), '.config'), 'relay', 'config.json');
}

/** The saved login, null when there is none, or a message when the file is unreadable. */
function readLogin(path: string): SavedLogin | null | string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = SAVED_LOGIN.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data;
  } catch {
    // Falls through to the message: a hand-edited file that isn't JSON.
  }
  return `${path} is not a saved login; run relay logout, then relay login`;
}

/**
 * The config, or a message naming the bad variable. Env wins over the saved login, and the saved
 * token only ever goes to the saved url, so pointing RELAY_URL elsewhere can't leak it.
 */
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
  const { RELAY_URL, RELAY_TOKEN, XDG_CONFIG_HOME } = parsed.data;
  const loginFile = loginFilePath(XDG_CONFIG_HOME);
  const saved = readLogin(loginFile);
  if (typeof saved === 'string') return { ok: false, message: saved };
  const url = RELAY_URL ?? saved?.url ?? DEFAULT_URL;
  const token = RELAY_TOKEN ?? (saved?.url === url ? saved.token : undefined);
  return {
    ok: true,
    config: {
      url,
      ...(token === undefined ? {} : { token }),
      loginFile,
    },
  };
}
