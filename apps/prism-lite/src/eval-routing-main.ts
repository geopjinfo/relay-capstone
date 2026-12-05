import { fileURLToPath } from 'node:url';
import { ROUTER_WEIGHTS } from './domain/router/weights.js';
import { runRoutingEval } from './routing-eval-cli.js';

const result = runRoutingEval(
  process.argv.slice(2),
  fileURLToPath(new URL('../', import.meta.url)),
  ROUTER_WEIGHTS,
);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
