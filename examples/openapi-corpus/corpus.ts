import { compileCheck, type ImportResult, type ImportedSpec } from '@relay/openapi-import';

/** One real spec, pinned to a commit and a hash so a vendor's next release can't move the result. */
export interface CorpusEntry {
  readonly name: string;
  readonly url: string;
  readonly sha256: string;
  readonly licence: string;
  readonly expect: {
    readonly operations: number;
    /** Skipped operations by reason; any reason not listed must not occur. */
    readonly skipped: Readonly<Record<string, number>>;
  };
}

const PINNED_RAW =
  /^https:\/\/raw\.githubusercontent\.com\/[\w.-]+\/[\w.-]+\/[0-9a-f]{40}\/[\w./-]+$/;

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function count(v: unknown, where: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0)
    throw new Error(`${where} must be a whole number`);
  return v;
}

function text(v: unknown, where: string): string {
  if (typeof v !== 'string' || v === '') throw new Error(`${where} must be a non-empty string`);
  return v;
}

/** Reads manifest.json, refusing an entry that isn't pinned to a commit and a SHA-256. */
export function parseManifest(value: unknown): readonly CorpusEntry[] {
  if (!isRecord(value) || !Array.isArray(value['entries']))
    throw new Error('the manifest needs an entries array');
  const names = new Set<string>();
  return value['entries'].map((raw: unknown, i): CorpusEntry => {
    const at = `entries[${String(i)}]`;
    if (!isRecord(raw) || !isRecord(raw['expect'])) throw new Error(`${at} needs an expect object`);
    const name = text(raw['name'], `${at}.name`);
    if (names.has(name)) throw new Error(`${at}.name repeats ${name}`);
    names.add(name);
    const url = text(raw['url'], `${at}.url`);
    // No dot segments: `<sha>/../main/x` would normalise to a branch path.
    if (!PINNED_RAW.test(url) || url.split('/').some((seg) => seg === '.' || seg === '..'))
      throw new Error(`${at}.url must be a raw.githubusercontent.com URL at a full commit SHA`);
    const sha256 = text(raw['sha256'], `${at}.sha256`);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`${at}.sha256 must be 64 hex digits`);
    const skippedRaw = raw['expect']['skipped'];
    if (!isRecord(skippedRaw)) throw new Error(`${at}.expect.skipped must be an object`);
    const skipped: Record<string, number> = {};
    for (const [reason, n] of Object.entries(skippedRaw))
      skipped[reason] = count(n, `${at}.expect.skipped.${reason}`);
    return {
      name,
      url,
      sha256,
      licence: text(raw['licence'], `${at}.licence`),
      expect: {
        operations: count(raw['expect']['operations'], `${at}.expect.operations`),
        skipped,
      },
    };
  });
}

/** Operation ids whose params or output check fails to compile. */
export function uncompiledChecks(spec: ImportedSpec): readonly string[] {
  return spec.operations
    .filter((o) => !compileCheck(o.params_check).ok || !compileCheck(o.output_check).ok)
    .map((o) => o.id);
}

/** What differs from the entry's expectations; empty means the spec imported as recorded. */
export function judge(entry: CorpusEntry, result: ImportResult): readonly string[] {
  if (!result.ok) return [`refused: ${result.code} (${result.message})`];
  const problems: string[] = [];
  const { operations, skipped } = result.spec;
  if (operations.length !== entry.expect.operations)
    problems.push(
      `imported ${String(operations.length)} operations, expected ${String(entry.expect.operations)}`,
    );
  const seen: Record<string, number> = {};
  for (const s of skipped) seen[s.reason] = (seen[s.reason] ?? 0) + 1;
  for (const reason of new Set([...Object.keys(seen), ...Object.keys(entry.expect.skipped)])) {
    const got = seen[reason] ?? 0;
    const want = entry.expect.skipped[reason] ?? 0;
    if (got !== want)
      problems.push(`skipped ${String(got)} as ${reason}, expected ${String(want)}`);
  }
  const broken = uncompiledChecks(result.spec);
  if (broken.length > 0)
    problems.push(`checks that don't compile: ${broken.slice(0, 5).join(', ')}`);
  return problems;
}
