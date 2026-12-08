import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { REDACTED } from '@relay/contract';
import { isSecretRef, SECRET_NAME_PATTERN, SECRET_REF_KEY } from '@relay/engine';
import type { RelayClient } from '@relay/sdk';
import { z } from 'zod';
import {
  ApiFailure,
  apiFailure,
  EXIT,
  isDefinition,
  jsonObject,
  UsageError,
  type ExitCode,
} from './common.js';
import { diffLines, redactLocal, stableJson } from './definition-json.js';
import { allWorkflowIds, deployDefinition, remoteOf, type FileIo } from './workflow-commands.js';

/**
 * A bundle (REQ-380, D-1658): workflow definitions and the names of the secrets they point at.
 * A secret's value never leaves the server, so a bundle holds none.
 */
const Bundle = z.strictObject({
  relay_bundle: z.literal(1),
  workflows: z.array(z.record(z.string(), z.unknown())).max(500),
  secrets: z.array(z.string().regex(SECRET_NAME_PATTERN)),
});
type Bundle = z.infer<typeof Bundle>;

const MAX_DEPTH = 64;

/** Raised when node params nest deeper than the walk goes, so no reference is missed silently. */
class TooDeep extends Error {}

/** Every `{"$secret": NAME}` under `value`; publish decides where one may sit. */
function collect(value: unknown, into: Set<string>, depth: number): void {
  if (depth > MAX_DEPTH) throw new TooDeep();
  if (isSecretRef(value)) {
    into.add(value[SECRET_REF_KEY]);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collect(v, into, depth + 1);
  } else if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) collect(v, into, depth + 1);
  }
}

const nodesOf = (definition: Record<string, unknown>): unknown[] => {
  const nodes = definition['nodes'];
  return Array.isArray(nodes) ? Array.from<unknown>(nodes) : [];
};
const paramsOf = (node: unknown): unknown =>
  typeof node === 'object' && node !== null && 'params' in node ? node.params : undefined;

/** The secret names a definition's node params reference, as the engine reads them (REQ-223). */
function secretNames(definition: Record<string, unknown>, into: Set<string>): void {
  for (const node of nodesOf(definition)) collect(paramsOf(node), into, 0);
}

/** The same value with each secret reference renamed by `map`. */
function renamed(value: unknown, map: ReadonlyMap<string, string>, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new TooDeep();
  if (isSecretRef(value)) {
    return { [SECRET_REF_KEY]: map.get(value[SECRET_REF_KEY]) ?? value[SECRET_REF_KEY] };
  }
  if (Array.isArray(value)) return value.map((v) => renamed(v, map, depth + 1));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, renamed(v, map, depth + 1)]),
    );
  }
  return value;
}

/** A definition with the references in its node params renamed. */
function renamedDefinition(
  definition: Record<string, unknown>,
  map: ReadonlyMap<string, string>,
): Record<string, unknown> {
  if (map.size === 0) return definition;
  return {
    ...definition,
    nodes: nodesOf(definition).map((node) =>
      typeof node === 'object' && node !== null && 'params' in node
        ? { ...node, params: renamed(node.params, map, 0) }
        : node,
    ),
  };
}

const holdsRedacted = (value: unknown): boolean => JSON.stringify(value).includes(`"${REDACTED}"`);

const webhookSecretOf = (definition: Record<string, unknown>): unknown => {
  const trigger = definition['trigger'];
  return typeof trigger === 'object' && trigger !== null && 'secret' in trigger
    ? trigger.secret
    : undefined;
};

/**
 * `relay export` (REQ-380): the serving version (or draft) of each named workflow, or of every
 * workflow, into one bundle file with the secret names they reference. A literal credential
 * reads back as `[Redacted]`, so such a workflow is named: the importer must send that value.
 */
export async function exportBundle(
  client: RelayClient,
  io: FileIo,
  ids: readonly string[],
  opts: { readonly out: string; readonly draft: boolean },
): Promise<ExitCode> {
  const wanted = ids.length > 0 ? [...new Set(ids)] : await allWorkflowIds(client);
  const workflows: Record<string, unknown>[] = [];
  const names = new Set<string>();
  let skipped = false;
  for (const id of wanted) {
    const remote = await remoteOf(client, id);
    if (remote.kind === 'missing') {
      io.err(`skipped ${id}: not found`);
      skipped = true;
      continue;
    }
    if (!opts.draft && remote.kind === 'draft') {
      io.err(`skipped ${id}: no serving version; export --draft takes drafts`);
      skipped = true;
      continue;
    }
    const definition = opts.draft ? remote.stored : remote.definition;
    if (!isDefinition(definition)) {
      io.err(`skipped ${id}: its definition doesn't read as one`);
      skipped = true;
      continue;
    }
    if (webhookSecretOf(definition) === REDACTED) {
      io.err(
        `${id}: its webhook secret exports as ${REDACTED}; a new target needs trigger.secret set in the bundle, an existing one keeps its own`,
      );
    }
    if (holdsRedacted(definition.nodes)) {
      io.err(
        `${id}: a literal credential exports as ${REDACTED}; a new target needs the value (better, a secret reference), an existing one keeps its own while the URL stays the same`,
      );
    }
    try {
      secretNames(definition, names);
    } catch (err) {
      if (!(err instanceof TooDeep)) throw err;
      io.err(`skipped ${id}: its params nest deeper than ${String(MAX_DEPTH)} levels`);
      skipped = true;
      continue;
    }
    workflows.push({ ...definition });
  }
  const bundle: Bundle = { relay_bundle: 1, workflows, secrets: [...names].sort() };
  const target = resolve(io.cwd ?? process.cwd(), opts.out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, stableJson(bundle));
  const n = workflows.length;
  io.out(
    `exported ${String(n)} workflow${n === 1 ? '' : 's'} and ${String(bundle.secrets.length)} secret name${bundle.secrets.length === 1 ? '' : 's'} to ${target}`,
  );
  return skipped ? EXIT.failed : EXIT.ok;
}

/** `--map-secrets OLD=NEW,OTHER=NEW2`: a rename per referenced secret name. */
export function parseSecretMap(text: string | undefined): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (text === undefined) return map;
  for (const pair of text.split(',')) {
    const [from, to, extra] = pair.split('=');
    if (
      from === undefined ||
      to === undefined ||
      extra !== undefined ||
      !SECRET_NAME_PATTERN.test(from) ||
      !SECRET_NAME_PATTERN.test(to)
    ) {
      throw new UsageError(`--map-secrets takes OLD=NEW pairs of secret names, got ${pair}`);
    }
    if (map.has(from)) throw new UsageError(`--map-secrets names ${from} twice`);
    map.set(from, to);
  }
  return map;
}

/**
 * The target's usable secret names, 'unlisted' where the key may not list them, or null where
 * the target keeps none (graded, or the store is off).
 */
async function targetSecrets(
  client: RelayClient,
): Promise<ReadonlySet<string> | 'unlisted' | null> {
  const res = await client.GET('/secrets');
  if (res.response.status === 404) return null;
  // Listing takes secrets:manage; a deploy key without it still imports, and publish checks.
  if (res.response.status === 403) return 'unlisted';
  if (res.data === undefined) throw apiFailure(res.response.status, res.error);
  // A secret whose every version is revoked can't be sent, so it counts as missing.
  return new Set(res.data.secrets.filter((s) => s.current_version !== null).map((s) => s.name));
}

/**
 * `relay import` (REQ-380): renames secret references by `--map-secrets`, refuses before any
 * write when the target lacks a secret the bundle needs, then deploys each workflow as
 * `relay deploy` does. `--dry-run` prints the plan and writes nothing.
 */
export async function importBundle(
  client: RelayClient,
  io: FileIo,
  file: string,
  opts: {
    readonly map: ReadonlyMap<string, string>;
    readonly dryRun: boolean;
    readonly force: boolean;
  },
): Promise<ExitCode> {
  const parsed = Bundle.safeParse(jsonObject(await readFile(file, 'utf8'), file));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new UsageError(
      `${file} is not a relay bundle: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`,
    );
  }
  const used = new Set<string>();
  const workflows: Record<string, unknown>[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const w of parsed.data.workflows) {
    const id = typeof w['id'] === 'string' ? w['id'] : '(no id)';
    if (!isDefinition(w)) {
      problems.push(`not a definition: ${id}`);
      continue;
    }
    if (seen.has(w.id)) problems.push(`${w.id} is in the bundle twice`);
    seen.add(w.id);
    try {
      secretNames(w, used);
      workflows.push(renamedDefinition(w, opts.map));
    } catch (err) {
      if (!(err instanceof TooDeep)) throw err;
      problems.push(`${w.id}: its params nest deeper than ${String(MAX_DEPTH)} levels`);
    }
  }
  for (const name of [...opts.map.keys()].filter((n) => !used.has(n))) {
    problems.push(`--map-secrets ${name}: no workflow in the bundle uses it`);
  }
  const needed = new Set<string>();
  for (const w of workflows) secretNames(w, needed);
  const have = needed.size === 0 ? null : await targetSecrets(client);
  if (have instanceof Set) {
    for (const name of [...needed].filter((n) => !have.has(n)).sort()) {
      problems.push(`missing secret ${name}: create it here first, or map it with --map-secrets`);
    }
  }
  if (problems.length > 0) {
    for (const line of problems) io.err(line);
    io.err('nothing imported');
    return EXIT.failed;
  }
  if (needed.size > 0 && !(have instanceof Set)) {
    io.out(
      have === 'unlisted'
        ? `this key can't list secrets (secrets:manage); publish checks the ${String(needed.size)} names`
        : `this server keeps no secrets list; publish checks the ${String(needed.size)} names`,
    );
  }
  if (opts.dryRun) {
    for (const w of workflows) {
      if (!isDefinition(w)) continue;
      const remote = await remoteOf(client, w.id);
      const same =
        remote.kind === 'serving' &&
        !remote.draftChanged &&
        diffLines(remote.definition, redactLocal(w)).length === 0;
      io.out(
        `${remote.kind === 'missing' ? 'would create' : same && !opts.force ? 'unchanged' : 'would update'} ${w.id}`,
      );
    }
    return EXIT.ok;
  }
  let failed = false;
  for (const w of workflows) {
    if (!isDefinition(w)) continue;
    try {
      if ((await deployDefinition(client, io, w, opts.force, null, false)) !== EXIT.ok)
        failed = true;
    } catch (err) {
      // One refused workflow doesn't stop the rest; each is named.
      if (!(err instanceof ApiFailure)) throw err;
      for (const line of err.lines) io.err(`${w.id}: ${line}`);
      failed = true;
    }
  }
  return failed ? EXIT.failed : EXIT.ok;
}
