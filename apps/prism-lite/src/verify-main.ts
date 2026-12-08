import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadVerifyConfig } from './config.js';
import { runVerify, writeReport } from './verify-cli.js';

const git = () => {
  const run = (args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8', timeout: 10_000 }).trim();
  return { commit: run(['rev-parse', 'HEAD']), dirty: run(['status', '--porcelain']) !== '' };
};

let config;
try {
  config = loadVerifyConfig();
} catch (err) {
  process.stderr.write(`${err instanceof ConfigError ? err.message : String(err)}\n`);
  process.exit(2);
}
const result = await runVerify(
  process.argv.slice(2),
  fileURLToPath(new URL('../', import.meta.url)),
  config,
  {
    fetch: (url, init) => fetch(url, init),
    now: () => performance.now(),
    clock: () => new Date(),
    git,
    write: writeReport,
  },
);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
