import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { RelayClient } from '@relay/sdk';
import { SettingsDocument, type SettingsImportResult } from '@relay/contract';
import { parse, stringify } from 'yaml';
import { apiFailure, EXIT, UsageError, type ExitCode } from './common.js';
import type { FileIo } from './workflow-commands.js';

const HEADER =
  '# Relay workspace settings. null means the workspace inherits the org value or default.\n' +
  '# Leave a key out to leave it alone on import.\n';

/** `relay settings export`: the workspace's own values as YAML, to a file or stdout (REQ-445). */
export async function exportSettings(
  client: RelayClient,
  io: FileIo,
  out: string | undefined,
): Promise<ExitCode> {
  const res = await client.GET('/settings/export');
  if (res.data === undefined) throw apiFailure(res.response.status, res.error);
  const text = HEADER + stringify(res.data);
  if (out === undefined) {
    for (const line of text.trimEnd().split('\n')) io.out(line);
    return EXIT.ok;
  }
  const target = resolve(io.cwd ?? process.cwd(), out);
  await writeFile(target, text);
  io.out(`exported settings to ${target}`);
  return EXIT.ok;
}

function documentOf(text: string, file: string): SettingsDocument {
  let raw: unknown;
  try {
    // YAML is a superset of JSON, so a JSON file reads the same way.
    raw = parse(text);
  } catch (err) {
    throw new UsageError(
      `${file} is not YAML: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const parsed = SettingsDocument.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(top)'}: ${i.message}`);
    throw new UsageError(`${file} is not a settings document: ${issues.join('; ')}`);
  }
  return parsed.data;
}

const shown = (value: number | null) => (value === null ? 'inherit' : String(value));

function printChanges(io: FileIo, result: SettingsImportResult): void {
  if (result.changes.length === 0) {
    io.out('no changes');
    return;
  }
  for (const c of result.changes) io.out(`${c.key}: ${shown(c.before)} -> ${shown(c.after)}`);
}

/**
 * `relay settings import`: shows the diff, and with --apply writes it with the versions that diff
 * saw, so a change someone made in between is a 409 rather than overwritten (REQ-445).
 */
export async function importSettings(
  client: RelayClient,
  io: FileIo,
  file: string,
  opts: { readonly apply: boolean; readonly exitCode: boolean },
): Promise<ExitCode> {
  const document = documentOf(await readFile(file, 'utf8'), file);
  const dry = await client.POST('/settings/import', { body: { document, apply: false } });
  if (dry.data === undefined) throw apiFailure(dry.response.status, dry.error);
  printChanges(io, dry.data);
  if (!opts.apply || dry.data.changes.length === 0) {
    return opts.exitCode && dry.data.changes.length > 0 ? EXIT.changed : EXIT.ok;
  }
  const applied = await client.POST('/settings/import', {
    body: { document, apply: true, versions: dry.data.versions },
  });
  if (applied.data === undefined) throw apiFailure(applied.response.status, applied.error);
  io.out(`applied ${String(applied.data.changes.length)} change(s)`);
  return EXIT.ok;
}
