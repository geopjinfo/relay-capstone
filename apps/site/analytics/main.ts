import { createInterface } from 'node:readline';
import { render, tally } from './tally.js';

// Usage: docker compose logs --no-log-prefix site | pnpm site:stats
const lines: string[] = [];
for await (const line of createInterface({ input: process.stdin })) lines.push(line);
process.stdout.write(render(tally(lines)));
