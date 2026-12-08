import { importAll } from './import.js';
import { exampleSuites } from './suites.js';

// `pnpm eval:suites -- --api <url>` saves the example eval suites into the key's workspace
// (REQ-500); `--print` writes them as JSON instead. The key comes from RELAY_API_KEY, never an
// argument, so it stays out of shell history. Exit 0 done, 1 a suite was refused, 2 bad usage.

const args = process.argv.slice(2);
if (args.includes('--print')) {
  process.stdout.write(`${JSON.stringify(exampleSuites(), null, 2)}\n`);
  process.exit(0);
}
const at = args.indexOf('--api');
const api = at === -1 ? undefined : args[at + 1];
const key = process.env['RELAY_API_KEY'];
if (api === undefined || key === undefined || key === '') {
  process.stderr.write('usage: RELAY_API_KEY=<key> pnpm eval:suites -- --api <url> | --print\n');
  process.exit(2);
}
const code = await importAll({
  fetch,
  api,
  key,
  log: (line) => {
    process.stdout.write(`${line}\n`);
  },
});
process.exit(code);
