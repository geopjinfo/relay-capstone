import { readFileSync } from 'node:fs';

export interface SecretFilesResult {
  /** The env with each `<NAME>_FILE` read into `<NAME>`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly issues: readonly { readonly path: string; readonly message: string }[];
}

/**
 * Lets a secret come from a file, such as a Docker or Kubernetes secret mount, instead of the
 * environment (REQ-276, ASVS 13.3.1): for each name, `<NAME>_FILE` names a file whose contents,
 * less one trailing newline, become `<NAME>`. Setting both is refused, so it is clear which one
 * applies. Issues name the variable and the rule, never the value or the file's contents.
 */
export function resolveSecretFiles(
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): SecretFilesResult {
  const out: Record<string, string | undefined> = { ...env };
  const issues: { path: string; message: string }[] = [];
  for (const name of names) {
    const fileVar = `${name}_FILE`;
    const file = env[fileVar];
    if (file === undefined || file === '') continue;
    if ((env[name] ?? '') !== '') {
      issues.push({ path: name, message: `set it or ${fileVar}, not both` });
      continue;
    }
    let text: string;
    try {
      text = readFile(file);
    } catch (err) {
      const why = err instanceof Error && 'code' in err ? String(err.code) : 'unreadable';
      issues.push({ path: fileVar, message: `can't be read (${why})` });
      continue;
    }
    const value = text.replace(/\r?\n$/, '');
    if (value === '') {
      issues.push({ path: fileVar, message: 'names an empty file' });
      continue;
    }
    out[name] = value;
  }
  return { env: out, issues };
}
