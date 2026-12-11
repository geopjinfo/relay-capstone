import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createRelayClient, type RelayClient } from '@relay/sdk';
import {
  describeError,
  EXIT,
  ApiFailure,
  apiFailure,
  isDefinition,
  jsonObject,
  printShapeIssues,
  printValidation,
  UsageError,
  type ExitCode,
} from './common.js';
import {
  GIT_COMMIT_HEADER,
  GIT_PULL_REQUEST_HEADER,
  GIT_PULL_REQUEST_MAX,
  GIT_PULL_REQUEST_PATTERN,
  type DiscoveredWorkflow,
} from '@relay/contract';
import type { CliConfig } from './config.js';
import { doctor } from './doctor.js';
import { exportSettings, importSettings } from './settings-commands.js';
import { bundled, cliPackageJson } from './embedded.js';
import { previewComment } from './preview-comment.js';
import { previewCommand } from './preview-command.js';
import { testCommand } from './test-command.js';
import { gitDeployOf } from './git-repo.js';
import { deploy, diff, login, logout, pull, pullAll } from './workflow-commands.js';
import { exportBundle, importBundle, parseSecretMap } from './bundle-commands.js';
import { deployChanged } from './deploy-changed.js';

function usage(message: string): never {
  throw new UsageError(message);
}

/** `--pull-request`, checked as the api checks it so a bad link fails before anything is sent. */
function pullRequestOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.length > GIT_PULL_REQUEST_MAX || !GIT_PULL_REQUEST_PATTERN.test(value)) {
    throw new UsageError('--pull-request must be a plain https link: a host and a path, no query');
  }
  return value;
}

export { EXIT, type ExitCode } from './common.js';

export interface CliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly config: CliConfig;
  /** Replaces the global fetch, for tests. */
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** All of standard input, where `relay login` reads its token. */
  readonly readStdin?: () => Promise<string>;
  /** Where `relay pull` resolves relative paths; the process's own by default. */
  readonly cwd?: string;
}

/**
 * `relay 0.0.0 (Apache-2.0)` from the CLI's own package.json (REQ-485), which sits one level
 * above both src/ and dist/, so the dev and built CLIs read the same file.
 */
export function versionLine(): string {
  const raw = cliPackageJson();
  const field = (key: string): string => {
    const value: unknown = typeof raw === 'object' && raw !== null ? Reflect.get(raw, key) : null;
    return typeof value === 'string' ? value : 'unknown';
  };
  return `relay ${field('version')} (${field('license')})`;
}

/** Where the licence files live: the CLI package ships only dist/, so it points at the repo. */
export const LICENCE_URL = 'https://github.com/geopjinfo/relay-capstone#license';

export const USAGE = `Usage: relay <command> [options]

Commands:
  validate <file.json>            Check a definition with publish's validator; stores nothing
  publish <workflowId>            Publish the workflow's draft
  trigger <workflowId>            Start a manual run and print its id
      --input <json>              Trigger input (default {})
      --input-file <path>         Trigger input from a JSON file
      --idempotency-key <key>     Send Idempotency-Key (production profile)
      --tail                      Then follow the run until it ends
  discover [workflowId]           List published workflows and where to start each, or
                                  show one's usage: when to use it, its input and examples
  tail <runId>                    Follow a run until it ends
      --interval <ms>             Poll interval (default 1000)
      --timeout <s>               Give up after this long (default 600)
  run <workflowId>                trigger --tail, with trigger's options
  login [--url <url>]             Check the token piped on stdin and save it with the url
  logout                          Delete the saved login
  pull <workflowId>               Write the serving version as stable JSON, and its saved
                                  test cases to relay/tests/<id>/ (production profile)
      --out <file>                Where (default relay/workflows/<id>.json, or the
                                  repository's folder in relay/relay.config.json)
      --draft                     The stored draft instead
  pull --all                      Every workflow into that folder (exit 1 if any is skipped)
  diff <file.json>                Compare a file with the serving version
      --exit-code                 Exit 4 when there are changes
  test <file.json>                Simulate the definition here, with no server (exit 0 on success)
      --fixtures <file.json>      trigger, ai, http, approvals, pins and stop_after, as /sandbox/simulate
      --stop-after <nodeId>       End after this node succeeds
  preview --base <commit>         For a pull request: every relay/workflows file changed since
                                  the commit, checked, diffed, narrated and its test cases in
                                  relay/tests/<id>/ simulated, as Markdown (exit 1 if any fails)
      --out <file>                Write the Markdown there and print one line per workflow
      --report <file>             Also write the report as data, for preview-comment
  preview-comment <report.json>   Render a --report file and create or edit the one preview
                                  comment on the pull request (GITHUB_TOKEN, GITHUB_REPOSITORY)
      --head-sha <commit>         The commit previewed; the pull request must still be at it
      --pr <number>               The pull request, or
      --head <owner:branch>       its head, to find a fork's pull request
      --author <login>            Whose earlier comment to edit (default github-actions[bot])
  deploy <file.json>              Validate, create or update, then publish, then save each
                                  changed test case in relay/tests/<id>/ (none is deleted)
      --force                     Even when nothing changed (a secret-only change)
      --ref <branch>              The branch a detached checkout deploys (Git link)
      --no-git                    Don't send the commit or set the Git link
                                  (a file in a repository with relay/relay.config.json
                                  must be committed; the server records its commit)
      --pull-request <url>        The pull request that merged the commit, recorded
                                  on the new version (Git deploys only)
  deploy-changed                  Deploy the workflow files that changed: by default
                                  each file changed since Relay last deployed it
      --base <commit>             Instead, the files changed since this commit, or
      --all                       every file
      --ref <branch>              The branch deployed, for a detached checkout
      --pull-request <url>        The pull request that merged it, or
      --find-pull-request         ask GitHub which one did (GITHUB_TOKEN, GITHUB_REPOSITORY)
  export [workflowId ...]         Serving versions of these workflows, or all, into one bundle
      --out <bundle.json>         with the names (never values) of the secrets they use
      --draft                     Stored drafts instead
  import <bundle.json>            Deploy each workflow in a bundle, as deploy does; refuses
                                  before any write when a secret it needs is missing here
      --map-secrets OLD=NEW,...   Rename secret references on the way in
      --dry-run                   Print what would be created or updated, write nothing
      --force                     Even when a workflow is unchanged
  settings export                 Print the workspace's own runtime settings as YAML
      --out <file>                Write them to a file instead
  settings import <file>          Show what a settings file would change (YAML or JSON)
      --apply                     Then write every change in one transaction
      --exit-code                 Exit 4 when there are changes and --apply is not set
  doctor                          Check the deployment's health (production profile)
      --strict                    Exit 1 on a warning too
      --json                      Print the answer as JSON

Environment: RELAY_URL (default the saved login's, else http://localhost:8080), RELAY_TOKEN
(demo token or API key; default the saved login's when the url matches).
Exit codes: 0 success, 1 refused, invalid or the run did not succeed, 2 usage, 3 tail timed out,
4 diff or settings import --exit-code found changes. doctor exits 1 when a check fails.
relay --version prints the version and licence.`;

const TERMINAL: ReadonlySet<string> = new Set(['succeeded', 'failed', 'cancelled']);

function positiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (!/^[0-9]{1,9}$/.test(raw) || Number(raw) < 1) {
    throw new UsageError(`--${name} must be a positive whole number`);
  }
  return Number(raw);
}

async function settings(
  client: RelayClient,
  io: CliIo,
  positionals: readonly string[],
  values: { readonly out?: string; readonly apply?: boolean; readonly 'exit-code'?: boolean },
): Promise<ExitCode> {
  const [sub, ...rest] = positionals;
  if (sub === 'export') {
    if (rest.length > 0) throw new UsageError('settings export takes --out, not a positional');
    return exportSettings(client, io, values.out);
  }
  if (sub === 'import') {
    return importSettings(client, io, one(rest, 'settings file'), {
      apply: values.apply === true,
      exitCode: values['exit-code'] === true,
    });
  }
  throw new UsageError('expected settings export or settings import <file>');
}

function one(positionals: readonly string[], what: string): string {
  const [value, extra] = positionals;
  if (value === undefined || extra !== undefined) throw new UsageError(`expected one ${what}`);
  return value;
}

async function validate(client: RelayClient, io: CliIo, file: string): Promise<ExitCode> {
  const definition = jsonObject(await readFile(file, 'utf8'), file);
  if (!isDefinition(definition)) {
    printShapeIssues(definition, io.out);
    return EXIT.failed;
  }
  const res = await client.POST('/workflows/validate', { body: definition });
  if (res.data === undefined) {
    io.err(describeError(res.response.status, res.error));
    return EXIT.failed;
  }
  printValidation(res.data, io.out);
  return res.data.valid ? EXIT.ok : EXIT.failed;
}

async function publish(client: RelayClient, io: CliIo, workflowId: string): Promise<ExitCode> {
  const res = await client.POST('/workflows/{workflowId}/publish', {
    params: { path: { workflowId } },
    body: null,
  });
  if (res.data === undefined) throw apiFailure(res.response.status, res.error);
  for (const w of res.data.warnings ?? []) io.out(`warning ${w.code}: ${w.message}`);
  io.out(`published ${res.data.id}`);
  return EXIT.ok;
}

async function tail(
  client: RelayClient,
  io: CliIo,
  runId: string,
  opts: { readonly intervalMs: number; readonly timeoutMs: number },
): Promise<ExitCode> {
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = io.now ?? Date.now;
  const deadline = now() + opts.timeoutMs;
  const shown = new Map<number, string>();
  let lastStatus = '';
  for (;;) {
    const res = await client.GET('/runs/{runId}', {
      params: { path: { runId }, query: { steps: 'summary' } },
    });
    if (res.data === undefined) {
      io.err(describeError(res.response.status, res.error));
      return EXIT.failed;
    }
    const run = res.data;
    for (const step of run.steps) {
      if (shown.get(step.step_seq) === step.status) continue;
      shown.set(step.step_seq, step.status);
      const why = step.error === null ? '' : ` ${step.error.code}`;
      io.out(`step ${String(step.step_seq)} ${step.node_id} (${step.type}) ${step.status}${why}`);
    }
    if (run.status !== lastStatus) {
      lastStatus = run.status;
      io.out(`run ${run.run_id} ${run.status}`);
    }
    if (TERMINAL.has(run.status)) {
      if (run.error !== null) io.err(`${run.error.code}: ${run.error.message}`);
      return run.status === 'succeeded' ? EXIT.ok : EXIT.failed;
    }
    if (now() >= deadline) {
      io.err(`run ${runId} still ${run.status} after the timeout`);
      return EXIT.timeout;
    }
    await sleep(opts.intervalMs);
  }
}

async function trigger(
  client: RelayClient,
  io: CliIo,
  workflowId: string,
  values: Readonly<Record<string, string | boolean | undefined>>,
): Promise<string | ExitCode> {
  const inline = values['input'];
  const file = values['input-file'];
  if (typeof inline === 'string' && typeof file === 'string') {
    throw new UsageError('give --input or --input-file, not both');
  }
  const input =
    typeof file === 'string'
      ? jsonObject(await readFile(file, 'utf8'), file)
      : typeof inline === 'string'
        ? jsonObject(inline, '--input')
        : {};
  const key = values['idempotency-key'];
  const res = await client.POST('/workflows/{workflowId}/trigger', {
    params: {
      path: { workflowId },
      ...(typeof key === 'string' ? { header: { 'idempotency-key': key } } : {}),
    },
    body: { input },
  });
  if (res.data === undefined) {
    io.err(describeError(res.response.status, res.error));
    return EXIT.failed;
  }
  const replayed = res.response.headers.get('idempotent-replayed') === 'true';
  io.out(`run ${res.data.run_id} ${res.data.status}${replayed ? ' (replayed)' : ''}`);
  return res.data.run_id;
}

type Json = Readonly<Record<string, unknown>>;

const isJson = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One page of `GET /catalog/workflows` (REQ-621), or the exit code after reporting its error. */
async function discoveryPage(
  client: RelayClient,
  io: CliIo,
  cursor: string | null,
): Promise<
  { readonly rows: readonly DiscoveredWorkflow[]; readonly next: string | null } | ExitCode
> {
  const res = await client.GET('/catalog/workflows', {
    params: { query: cursor === null ? {} : { cursor } },
  });
  if (res.data === undefined) {
    io.err(describeError(res.response.status, res.error));
    return EXIT.failed;
  }
  return { rows: res.data.workflows, next: res.data.next_cursor };
}

/** Every published workflow, following next_cursor to the last page. */
async function allPublished(
  client: RelayClient,
  io: CliIo,
): Promise<readonly DiscoveredWorkflow[] | ExitCode> {
  const rows: DiscoveredWorkflow[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await discoveryPage(client, io, cursor);
    if (typeof page === 'number') return page;
    rows.push(...page.rows);
    cursor = page.next;
    // A cursor the api already gave would page forever; say so rather than list part silently.
    if (cursor !== null && seen.has(cursor)) {
      io.err('the api repeated a page cursor; the list may be incomplete');
      break;
    }
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  return rows;
}

const startLine = (w: DiscoveredWorkflow): string =>
  w.trigger.path === null ? w.trigger.type : `${w.trigger.type} POST ${w.trigger.path}`;

const typeName = (schema: unknown): string => {
  if (!isJson(schema)) return 'any';
  const type = schema['type'];
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) return type.map(String).join('|');
  return 'any';
};

/** One line per top-level field of input_schema: name, type, required or optional, description. */
function inputLines(schema: Json): string[] {
  const props = isJson(schema['properties']) ? Object.entries(schema['properties']) : [];
  const required = new Set(Array.isArray(schema['required']) ? schema['required'].map(String) : []);
  const closed = schema['additionalProperties'] === false;
  if (props.length === 0) return [closed ? 'input: an empty object' : 'input: any object'];
  const nameWidth = Math.max(...props.map(([name]) => name.length));
  const typeWidth = Math.max(...props.map(([, s]) => typeName(s).length));
  return [
    closed ? 'input (no other fields):' : 'input:',
    ...props.map(([name, s]) => {
      const description = isJson(s) && typeof s['description'] === 'string' ? s['description'] : '';
      const need = required.has(name) ? 'required' : 'optional';
      return `  ${name.padEnd(nameWidth)}  ${typeName(s).padEnd(typeWidth)}  ${need}  ${description}`.trimEnd();
    }),
  ];
}

/** Collapses whitespace, so a multi-line paragraph prints on one line. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

async function discover(
  client: RelayClient,
  io: CliIo,
  workflowId: string | undefined,
): Promise<ExitCode> {
  const rows = await allPublished(client, io);
  if (typeof rows === 'number') return rows;
  if (workflowId === undefined) {
    for (const w of rows) {
      const flags = [
        ...(w.needs_approval ? ['[approval]'] : []),
        ...(w.side_effects.length > 0 ? [`[changes: ${w.side_effects.join(', ')}]`] : []),
      ];
      io.out([`${w.id} v${String(w.version)} ${startLine(w)}`, ...flags].join(' '));
      const first = w.usage?.when_to_use.split('\n')[0];
      io.out(`  ${first === undefined ? '(no usage block)' : oneLine(first)}`);
    }
    return EXIT.ok;
  }
  const w = rows.find((row) => row.id === workflowId);
  if (w === undefined) {
    io.err(`${workflowId} is not published`);
    return EXIT.failed;
  }
  io.out(`${w.id} v${String(w.version)}: ${w.name}`);
  io.out(
    w.trigger.path === null
      ? `start: on its schedule (${w.trigger.type})`
      : `start: POST ${w.trigger.path} (${w.trigger.type})`,
  );
  if (w.usage === null) {
    io.out('when to use: not declared (no usage block)');
  } else {
    io.out(`when to use: ${oneLine(w.usage.when_to_use)}`);
    for (const line of w.usage.input_schema === undefined
      ? ['input: not declared']
      : inputLines(w.usage.input_schema)) {
      io.out(line);
    }
    for (const ex of w.usage.examples ?? []) {
      io.out(`example ${ex.name}: ${JSON.stringify(ex.input)}`);
    }
    if (w.usage.returns !== undefined) io.out(`returns: ${oneLine(w.usage.returns)}`);
  }
  const changes = w.side_effects.length === 0 ? 'nothing outside Relay' : w.side_effects.join(', ');
  io.out(
    `approval: ${w.needs_approval ? 'yes' : 'no'}; changes: ${changes}; AI steps: ${String(w.ai_steps)}`,
  );
  return EXIT.ok;
}

/** Runs one command and returns its exit code; never calls process.exit (REQ-228). */
export async function runCli(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    io.out(USAGE);
    return command === undefined ? EXIT.usage : EXIT.ok;
  }
  if (command === '--version' || command === 'version') {
    io.out(versionLine());
    io.out(
      'Licensed under the Apache License, Version 2.0. Licence, NOTICE and third-party notices:',
    );
    io.out(bundled() ? 'LICENSE, NOTICE and THIRD_PARTY_NOTICES.md beside relay.mjs' : LICENCE_URL);
    return EXIT.ok;
  }
  if (io.config.loginProblem !== undefined && command !== 'logout') {
    io.err(`relay: ${io.config.loginProblem}`);
  }
  const clientWith = (headers?: Readonly<Record<string, string>>) =>
    createRelayClient({
      baseUrl: io.config.url,
      ...(io.config.token === undefined ? {} : { token: io.config.token }),
      ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
      ...(headers === undefined ? {} : { headers }),
    });
  const client = clientWith();
  /** A client whose every write names the deploy's commit, and its pull request if known. */
  const gitWriter = (commit: string, pr: string | undefined) =>
    clientWith({
      [GIT_COMMIT_HEADER]: commit,
      ...(pr === undefined ? {} : { [GIT_PULL_REQUEST_HEADER]: pr }),
    });
  try {
    const { values, positionals } = parseArgs({
      args: [...rest],
      allowPositionals: true,
      strict: true,
      options: {
        input: { type: 'string' },
        'input-file': { type: 'string' },
        'idempotency-key': { type: 'string' },
        tail: { type: 'boolean' },
        url: { type: 'string' },
        out: { type: 'string' },
        draft: { type: 'boolean' },
        'exit-code': { type: 'boolean' },
        force: { type: 'boolean' },
        fixtures: { type: 'string' },
        'stop-after': { type: 'string' },
        interval: { type: 'string' },
        timeout: { type: 'string' },
        strict: { type: 'boolean' },
        json: { type: 'boolean' },
        apply: { type: 'boolean' },
        all: { type: 'boolean' },
        ref: { type: 'string' },
        'no-git': { type: 'boolean' },
        'pull-request': { type: 'string' },
        'find-pull-request': { type: 'boolean' },
        base: { type: 'string' },
        report: { type: 'string' },
        'head-sha': { type: 'string' },
        head: { type: 'string' },
        pr: { type: 'string' },
        author: { type: 'string' },
        'map-secrets': { type: 'string' },
        'dry-run': { type: 'boolean' },
      },
    });
    if (command !== 'doctor' && (values.strict === true || values.json === true)) {
      throw new UsageError('--strict and --json are doctor options');
    }
    const tailOpts = {
      intervalMs: positiveInt(values.interval, 1000, 'interval'),
      timeoutMs: positiveInt(values.timeout, 600, 'timeout') * 1000,
    };
    switch (command) {
      case 'validate':
        return await validate(client, io, one(positionals, 'definition file'));
      case 'publish':
        return await publish(client, io, one(positionals, 'workflow id'));
      case 'trigger':
      case 'run': {
        const started = await trigger(client, io, one(positionals, 'workflow id'), values);
        if (typeof started !== 'string') return started;
        const follow = command === 'run' || values.tail === true;
        return follow ? await tail(client, io, started, tailOpts) : EXIT.ok;
      }
      case 'login':
        if (positionals.length > 0) throw new UsageError('login takes --url, not a positional');
        return await login(io, values.url ?? io.config.url);
      case 'logout':
        return logout(io);
      case 'pull':
        if (values.all === true) {
          if (positionals.length > 0 || values.out !== undefined) {
            throw new UsageError('pull --all takes no workflow id and no --out');
          }
          return await pullAll(client, io, { draft: values.draft === true });
        }
        return await pull(client, io, one(positionals, 'workflow id'), {
          out: values.out,
          draft: values.draft === true,
        });
      case 'diff':
        return await diff(
          client,
          io,
          one(positionals, 'definition file'),
          values['exit-code'] === true,
        );
      case 'preview': {
        if (positionals.length > 0)
          throw new UsageError('preview takes --base, --out and --report only');
        if (values.base === undefined) throw new UsageError('preview needs --base <commit>');
        return await previewCommand(io, {
          base: values.base,
          out: values.out,
          json: values.report,
          cwd: io.cwd ?? process.cwd(),
        });
      }
      case 'preview-comment': {
        const github = io.config.github ?? {};
        const token = github.token;
        if (token === undefined) {
          throw new UsageError('preview-comment needs GITHUB_TOKEN');
        }
        if (values['head-sha'] === undefined) {
          throw new UsageError('preview-comment needs --head-sha <commit>');
        }
        return await previewComment(
          io,
          {
            token,
            repository: github.repository ?? '',
            apiUrl: github.apiUrl ?? 'https://api.github.com',
            summaryFile: github.summaryFile,
          },
          {
            report: one(positionals, 'report file'),
            headSha: values['head-sha'],
            pr: values.pr === undefined ? undefined : positiveInt(values.pr, 1, 'pr'),
            head: values.head,
            author: values.author ?? 'github-actions[bot]',
          },
          io.fetch,
        );
      }
      case 'test':
        return await testCommand(io, one(positionals, 'definition file'), {
          fixtures: values.fixtures,
          stopAfter: values['stop-after'],
        });
      case 'deploy': {
        const file = one(positionals, 'definition file');
        if (values['no-git'] === true && values.ref !== undefined) {
          throw new UsageError('--ref names the branch of a Git deploy; drop it with --no-git');
        }
        const git = values['no-git'] === true ? null : gitDeployOf(file, values.ref);
        if (git === null && values.ref !== undefined) {
          throw new UsageError(`--ref needs ${file} in a repository with relay/relay.config.json`);
        }
        const pr = pullRequestOf(values['pull-request']);
        if (pr !== undefined && git === null) {
          throw new UsageError('--pull-request needs a Git deploy; drop --no-git');
        }
        // Every write of a Git deploy names its commit, so a workflow managed in Git takes it.
        const writer = git === null ? client : gitWriter(git.commit, pr);
        return await deploy(writer, io, file, values.force === true, git);
      }
      case 'deploy-changed': {
        if (positionals.length > 0) throw new UsageError('deploy-changed takes options only');
        if (values.all === true && values.base !== undefined) {
          throw new UsageError('deploy-changed takes --base or --all, not both');
        }
        if (values['pull-request'] !== undefined && values['find-pull-request'] === true) {
          throw new UsageError('pass --pull-request or --find-pull-request, not both');
        }
        const github = io.config.github ?? {};
        return await deployChanged(gitWriter, io, {
          // --all is the zero base: every file, as a branch's first push deploys.
          base: values.all === true ? '0'.repeat(40) : values.base,
          ref: values.ref,
          cwd: io.cwd ?? process.cwd(),
          pullRequest: pullRequestOf(values['pull-request']),
          github:
            values['find-pull-request'] !== true
              ? undefined
              : github.token === undefined || github.repository === undefined
                ? usage('--find-pull-request needs GITHUB_TOKEN and GITHUB_REPOSITORY')
                : {
                    token: github.token,
                    repository: github.repository,
                    apiUrl: github.apiUrl ?? 'https://api.github.com',
                  },
          fetch: io.fetch ?? globalThis.fetch,
        });
      }
      case 'export': {
        if (values.out === undefined) throw new UsageError('export needs --out <bundle.json>');
        return await exportBundle(client, io, positionals, {
          out: values.out,
          draft: values.draft === true,
        });
      }
      case 'import':
        return await importBundle(client, io, one(positionals, 'bundle file'), {
          map: parseSecretMap(values['map-secrets']),
          dryRun: values['dry-run'] === true,
          force: values.force === true,
        });
      case 'discover': {
        if (positionals.length > 1) throw new UsageError('expected at most one workflow id');
        return await discover(client, io, positionals[0]);
      }
      case 'doctor':
        if (positionals.length > 0) throw new UsageError('doctor takes no positional');
        return await doctor(client, io, {
          strict: values.strict === true,
          json: values.json === true,
        });
      case 'tail':
        return await tail(client, io, one(positionals, 'run id'), tailOpts);
      case 'settings':
        return await settings(client, io, positionals, values);
      default:
        throw new UsageError(`unknown command ${command}`);
    }
  } catch (err) {
    if (err instanceof ApiFailure) {
      for (const line of err.lines) io.err(line);
      return EXIT.failed;
    }
    if (err instanceof UsageError || (err instanceof TypeError && 'code' in err)) {
      io.err(`relay: ${err.message}`);
      io.err('Run relay help for usage.');
      return EXIT.usage;
    }
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      io.err(`relay: ${err.message}`);
      return EXIT.usage;
    }
    if (err instanceof TypeError) {
      io.err(`relay: can't reach ${io.config.url}: ${err.message}`);
      return EXIT.failed;
    }
    throw err;
  }
}
