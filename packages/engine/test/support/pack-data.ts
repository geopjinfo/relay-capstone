import { readFileSync } from 'node:fs';

// Tests read the pack files the way each app's main.ts will: once, as parsed JSON.
export function readPackJson(name: 'node_catalog.json' | 'seed_workflows.json'): unknown {
  const url = new URL(`../../../../pack/data/${name}`, import.meta.url);
  const parsed: unknown = JSON.parse(readFileSync(url, 'utf8'));
  return parsed;
}

export function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array');
  const items: unknown[] = value;
  return items;
}

/** One parsed JSON value per non-empty line of a pack .jsonl file. */
export function readPackLines(name: 'sample_payloads.jsonl'): unknown[] {
  const url = new URL(`../../../../pack/data/${name}`, import.meta.url);
  return readFileSync(url, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line): unknown => JSON.parse(line));
}

/** The repo's .env.example as key/value pairs, comments and blank lines left out. */
export function readEnvExample(): Map<string, string> {
  const url = new URL('../../../../.env.example', import.meta.url);
  const pairs = readFileSync(url, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && line.includes('='))
    .map((line): [string, string] => [
      line.slice(0, line.indexOf('=')),
      line.slice(line.indexOf('=') + 1),
    ]);
  return new Map(pairs);
}
