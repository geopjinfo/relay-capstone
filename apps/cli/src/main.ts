#!/usr/bin/env node
import { EXIT, runCli } from './cli.js';
import { loadCliConfig } from './config.js';

const out = (line: string): void => void process.stdout.write(`${line}\n`);
const err = (line: string): void => void process.stderr.write(`${line}\n`);
const loaded = loadCliConfig();
if (loaded.ok) {
  process.exitCode = await runCli(process.argv.slice(2), { out, err, config: loaded.config });
} else {
  err(`relay: ${loaded.message}`);
  process.exitCode = EXIT.usage;
}
