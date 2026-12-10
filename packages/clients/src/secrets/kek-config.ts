import { readFileSync } from 'node:fs';

/** Where the KEK comes from (REQ-223): exactly one of the value or a file holding it. */
export interface KekSource {
  readonly kek?: string | undefined;
  readonly kekFile?: string | undefined;
  /** Earlier KEKs, comma-separated, kept only while workspace keys are rewrapped. */
  readonly previous?: string | undefined;
  /** The per-org KEK file (REQ-763); unset means every org uses the install's KEK. */
  readonly orgKeksFile?: string | undefined;
}

export interface LocalKeks {
  readonly current: Buffer;
  readonly previous: readonly Buffer[];
  /** Orgs with their own KEK (REQ-763); absent or empty when none has. */
  readonly orgs?: ReadonlyMap<string, LocalKeks>;
}

export type KekConfigResult =
  | { readonly ok: true; readonly keks: LocalKeks }
  | { readonly ok: false; readonly issues: readonly { path: string; message: string }[] };

const ORG_FILE = 'RELAY_SECRETS_ORG_KEKS_FILE';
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
  const orgs = loadOrgKeks(src.orgKeksFile, readFile);
  if (!orgs.ok) issues.push(...orgs.issues);
  if (issues.length > 0 || current === undefined || !orgs.ok) return { ok: false, issues };
  // An org KEK that is also the install's would survive the org's shred.
  const install = new Set([current, ...previous].map((k) => k.toString('hex')));
  for (const [org, k] of orgs.orgKeks)
    if ([k.current, ...k.previous].some((x) => install.has(x.toString('hex'))))
      issues.push({ path: `${ORG_FILE} ${org}`, message: "reuses the install's KEK" });
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    keks:
      orgs.orgKeks.size === 0 ? { current, previous } : { current, previous, orgs: orgs.orgKeks },
  };
}

/** Each org's own KEKs (REQ-763), by org id. Empty when the install has none. */
export type OrgKeks = ReadonlyMap<string, LocalKeks>;

export type OrgKekConfigResult =
  | { readonly ok: true; readonly orgKeks: OrgKeks }
  | { readonly ok: false; readonly issues: readonly { path: string; message: string }[] };

const ORG_ID = /^org_[A-Za-z0-9_-]{1,64}$/;

/**
 * Reads the per-org KEK file once at startup: a JSON object from org id to
 * `{ "current": KEK, "previous": [KEK, ...] }`. Unset means no org has its own KEK. Every problem
 * names the org, never a key.
 */
export function loadOrgKeks(
  file: string | undefined,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): OrgKekConfigResult {
  if (file === undefined) return { ok: true, orgKeks: new Map() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(file));
  } catch (err) {
    const why =
      err instanceof SyntaxError
        ? 'is not JSON'
        : `can't be read (${err instanceof Error && 'code' in err ? String(err.code) : 'unreadable'})`;
    return { ok: false, issues: [{ path: ORG_FILE, message: why }] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return { ok: false, issues: [{ path: ORG_FILE, message: 'must be a JSON object by org id' }] };
  const issues: { path: string; message: string }[] = [];
  const out = new Map<string, LocalKeks>();
  const seen = new Set<string>();
  const entries: [string, unknown][] = Object.entries(parsed);
  for (const [n, [org, entry]] of entries.map((e, i) => [i + 1, e] as const)) {
    const at = `${ORG_FILE} ${org}`;
    if (!ORG_ID.test(org)) {
      // The key is never echoed: an operator who pasted a KEK there would see it in the log.
      issues.push({ path: ORG_FILE, message: `entry ${String(n)} is not keyed by an org id` });
      continue;
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      issues.push({ path: at, message: 'must be { "current": KEK, "previous": [KEK, ...] }' });
      continue;
    }
    const pairs: [string, unknown][] = Object.entries(entry);
    const fields = new Map(pairs);
    const currentText = fields.get('current');
    const current = typeof currentText === 'string' ? decodeKek(currentText) : undefined;
    if (current === undefined) {
      issues.push({ path: `${at} current`, message: KEY_HELP });
      continue;
    }
    const rawPrevious = fields.get('previous') ?? [];
    if (!Array.isArray(rawPrevious)) {
      issues.push({ path: `${at} previous`, message: 'must be a list' });
      continue;
    }
    const previous: Buffer[] = [];
    for (const [i, text] of rawPrevious.entries()) {
      const k = typeof text === 'string' ? decodeKek(text) : undefined;
      if (k === undefined)
        issues.push({ path: `${at} previous`, message: `entry ${String(i + 1)} ${KEY_HELP}` });
      else previous.push(k);
    }
    // One KEK shared by two orgs would let either org's key outlive the other's shred.
    for (const k of [current, ...previous]) {
      const hex = k.toString('hex');
      if (seen.has(hex))
        issues.push({ path: at, message: 'lists a KEK twice or shares one with another org' });
      seen.add(hex);
    }
    out.set(org, { current, previous });
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, orgKeks: out };
}
