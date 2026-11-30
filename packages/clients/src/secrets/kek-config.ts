import { readFileSync } from 'node:fs';

/** Where the KEK comes from (REQ-223): exactly one of the value or a file holding it. */
export interface KekSource {
  readonly kek?: string | undefined;
  readonly kekFile?: string | undefined;
  /** Earlier KEKs, comma-separated, kept only while workspace keys are rewrapped. */
  readonly previous?: string | undefined;
}

export interface LocalKeks {
  readonly current: Buffer;
  readonly previous: readonly Buffer[];
}

export type KekConfigResult =
  | { readonly ok: true; readonly keks: LocalKeks }
  | { readonly ok: false; readonly issues: readonly { path: string; message: string }[] };

const KEY_HELP = 'must be 32 random bytes as base64 (44 characters) or hex (64 characters)';

/** 32 bytes from base64 or hex text; undefined for anything else. */
export function decodeKek(text: string): Buffer | undefined {
  const t = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(t)) return Buffer.from(t, 'hex');
  if (/^[A-Za-z0-9+/]{43}=$/.test(t)) {
    const b = Buffer.from(t, 'base64');
    return b.length === 32 ? b : undefined;
  }
  return undefined;
}

/**
 * Reads the KEK settings once at startup, naming the variable on any problem. The file is read
 * here so a bad path fails the process at boot, not on the first secret.
 */
export function loadLocalKeks(
  src: KekSource,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): KekConfigResult {
  const issues: { path: string; message: string }[] = [];
  let currentText: string | undefined;
  if (src.kek !== undefined && src.kekFile !== undefined) {
    issues.push({
      path: 'RELAY_SECRETS_KEK',
      message: 'set it or RELAY_SECRETS_KEK_FILE, not both',
    });
  } else if (src.kek !== undefined) {
    currentText = src.kek;
  } else if (src.kekFile !== undefined) {
    try {
      currentText = readFile(src.kekFile);
    } catch (err) {
      const why = err instanceof Error && 'code' in err ? String(err.code) : 'unreadable';
      issues.push({ path: 'RELAY_SECRETS_KEK_FILE', message: `can't be read (${why})` });
    }
  } else {
    issues.push({
      path: 'RELAY_SECRETS_KEK',
      message: 'RELAY_SECRETS_KEK or RELAY_SECRETS_KEK_FILE is required when RELAY_SECRETS=true',
    });
  }
  const current = currentText === undefined ? undefined : decodeKek(currentText);
  if (currentText !== undefined && current === undefined)
    issues.push({
      path: src.kekFile === undefined ? 'RELAY_SECRETS_KEK' : 'RELAY_SECRETS_KEK_FILE',
      message: KEY_HELP,
    });
  const previous: Buffer[] = [];
  for (const [i, part] of (src.previous ?? '').split(',').entries()) {
    if (part.trim() === '') continue;
    const k = decodeKek(part);
    if (k === undefined)
      issues.push({
        path: 'RELAY_SECRETS_KEK_PREVIOUS',
        message: `entry ${String(i + 1)} ${KEY_HELP}`,
      });
    else previous.push(k);
  }
  if (issues.length > 0 || current === undefined) return { ok: false, issues };
  return { ok: true, keks: { current, previous } };
}
