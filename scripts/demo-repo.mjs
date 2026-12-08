// REQ-505, REQ-506: builds the demo repository for the pull request preview and deploy on merge.
//   node scripts/demo-repo.mjs init --out <dir> --sha <full commit> --repository <https url>
//   node scripts/demo-repo.mjs change --dir <dir>
// `init` lays out relay/ from examples/demo-repo and the three example Actions workflows pinned
// to one Relay commit, as one commit on main. `change` adds the demo pull request's commit on its
// own branch. Pushing, opening the pull request and merging stay with whoever owns the repository
// (docs/RUNBOOK.md, Demo repository).
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CHANGE_BRANCH,
  MEDIUM_CASE,
  pinActions,
  raiseLimit,
  relayConfig,
} from './demo-repo-plan.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = join(ROOT, 'examples/demo-repo');
const ACTIONS = join(ROOT, 'examples/github-actions');
const WORKFLOW = 'relay/workflows/wf_demo_expense.json';

const { positionals, values: opt } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    dir: { type: 'string' },
    sha: { type: 'string' },
    repository: { type: 'string' },
  },
});

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();

const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

function init() {
  if (opt.out === undefined || opt.sha === undefined || opt.repository === undefined)
    throw new Error('init needs --out, --sha and --repository');
  const out = resolve(opt.out);
  if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`${out} is not empty`);
  const config = relayConfig(opt.repository);
  // Another repository can only use the Action at a commit GitHub has: one on main here.
  try {
    git(ROOT, 'merge-base', '--is-ancestor', opt.sha, 'origin/main');
  } catch {
    throw new Error(`${opt.sha} is not a commit on origin/main; fetch, or pick one that is`);
  }
  const pinned = readdirSync(ACTIONS)
    .filter((f) => f.endsWith('.yml'))
    .map((f) => [f, pinActions(readFileSync(join(ACTIONS, f), 'utf8'), opt.sha)]);
  mkdirSync(out, { recursive: true });
  cpSync(join(TEMPLATE, 'relay'), join(out, 'relay'), { recursive: true });
  cpSync(join(TEMPLATE, 'README.md'), join(out, 'README.md'));
  writeFileSync(join(out, 'relay/relay.config.json'), config);
  mkdirSync(join(out, '.github/workflows'), { recursive: true });
  for (const [f, text] of pinned) writeFileSync(join(out, '.github/workflows', f), text);
  git(out, 'init', '-q', '-b', 'main');
  git(out, 'add', 'README.md', 'relay', '.github');
  git(out, 'commit', '-q', '-m', 'Keep the expense approval workflow in Git');
  console.log(`demo-repo: ${out} on main at ${git(out, 'rev-parse', 'HEAD')}`);
}

function change() {
  if (opt.dir === undefined) throw new Error('change needs --dir');
  const dir = resolve(opt.dir);
  git(dir, 'switch', '-q', '-c', CHANGE_BRANCH, 'main');
  const path = join(dir, WORKFLOW);
  writeFileSync(path, raiseLimit(readFileSync(path, 'utf8')));
  writeJson(join(dir, 'relay/tests/wf_demo_expense/medium.json'), MEDIUM_CASE);
  git(dir, 'add', WORKFLOW, 'relay/tests/wf_demo_expense/medium.json');
  git(dir, 'commit', '-q', '-m', 'Approve expenses up to $250 without a review');
  console.log(`demo-repo: ${CHANGE_BRANCH} at ${git(dir, 'rev-parse', 'HEAD')}`);
}

const commands = { init, change };
const command = commands[positionals[0] ?? ''];
if (command === undefined) {
  console.error('usage: node scripts/demo-repo.mjs init|change ...');
  process.exit(2);
}
try {
  command();
} catch (err) {
  console.error(`demo-repo: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
