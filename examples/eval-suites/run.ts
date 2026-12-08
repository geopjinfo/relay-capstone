import { main } from './import.js';

// `RELAY_API_KEY=<key> pnpm eval:suites -- --api <url>` saves the example eval suites into the
// key's workspace (REQ-500); `--print` writes them as JSON instead.

process.exit(
  await main(process.argv.slice(2), process.env, {
    fetch,
    out: (line) => {
      process.stdout.write(`${line}\n`);
    },
    err: (line) => {
      process.stderr.write(`${line}\n`);
    },
  }),
);
