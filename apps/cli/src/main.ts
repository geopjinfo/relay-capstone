#!/usr/bin/env node
import { text } from 'node:stream/consumers';
import { EXIT, runCli } from './cli.js';
import { loadCliConfig } from './config.js';

const out = (line: string): void => void process.stdout.write(`${line}\n`);
const err = (line: string): void => void process.stderr.write(`${line}\n`);
const loaded = loadCliConfig();
if (loaded.ok) {
  // A terminal can't hide what's typed, so login only takes a piped token.
  const readStdin = (): Promise<string> =>
    process.stdin.isTTY ? Promise.resolve('') : text(process.stdin);
  process.exitCode = await runCli(process.argv.slice(2), {
    out,
    err,
    config: loaded.config,
    readStdin,
  });
} else {
  err(`relay: ${loaded.message}`);
  process.exitCode = EXIT.usage;
}
