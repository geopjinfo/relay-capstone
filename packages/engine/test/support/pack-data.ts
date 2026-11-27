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
