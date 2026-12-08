import { execFileSync } from 'node:child_process';
import { publishRun } from './publish-run.js';

// `pnpm eval:publish --suite trustdesk|nl --release <tag> --cost-usd <n> <report> <report> <report>`
// (REQ-550). Exit 0 written, 2 refused.

const root = new URL('../../', import.meta.url);
const result = publishRun({
  args: process.argv.slice(2),
  env: process.env,
  root,
  git: (args) => execFileSync('git', [...args], { cwd: root, encoding: 'utf8' }).trim(),
  now: new Date(),
});
if (result.code === 0) process.stdout.write(`wrote ${result.wrote.join(' and ')}\n`);
else process.stderr.write(`eval:publish refused: ${result.reason}\n`);
process.exit(result.code);
