import { fileURLToPath } from 'node:url';
import { runCacheEval } from './cache-eval-cli.js';

const result = await runCacheEval(
  process.argv.slice(2),
  fileURLToPath(new URL('../', import.meta.url)),
);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
