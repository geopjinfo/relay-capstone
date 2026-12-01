import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDataset, DatasetError, type Dataset, type RawDataset } from '../domain/dataset.js';

/** The dataset shipped with the service; same depth from src and dist. */
export const BUNDLED_DATA_DIR = fileURLToPath(new URL('../../data', import.meta.url));

async function json(dir: string, file: string, issues: string[]): Promise<unknown> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, file), 'utf8'));
    return parsed;
  } catch (err) {
    issues.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

async function jsonl(dir: string, file: string, issues: string[]): Promise<unknown[]> {
  let text: string;
  try {
    text = await readFile(join(dir, file), 'utf8');
  } catch (err) {
    issues.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
  const rows: unknown[] = [];
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    try {
      const row: unknown = JSON.parse(line);
      rows.push(row);
    } catch {
      issues.push(`${file}:${String(i + 1)}: not JSON`);
    }
  });
  return rows;
}

async function kbFiles(
  kbDir: string,
  names: readonly string[],
  issues: string[],
): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for (const n of names) {
    const path = `knowledge_base/${n}`;
    try {
      files.push({ path, text: await readFile(join(kbDir, n), 'utf8') });
    } catch (err) {
      issues.push(`${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return files;
}

/**
 * Reads a dataset folder in the brief's layout (`customers.json`, `orders.json`,
 * `tickets.json`, `tool_actions.json`, `eval_cases.jsonl`, `knowledge_base/*.md`) and checks it.
 */
export async function readDataset(dir: string = BUNDLED_DATA_DIR): Promise<Dataset> {
  const issues: string[] = [];
  const kbDir = join(dir, 'knowledge_base');
  let names: string[] = [];
  try {
    names = (await readdir(kbDir)).filter((n) => n.endsWith('.md')).sort();
  } catch (err) {
    issues.push(`knowledge_base: ${err instanceof Error ? err.message : String(err)}`);
  }
  const raw: RawDataset = {
    customers: await json(dir, 'customers.json', issues),
    orders: await json(dir, 'orders.json', issues),
    tickets: await json(dir, 'tickets.json', issues),
    tools: await json(dir, 'tool_actions.json', issues),
    evalCases: await jsonl(dir, 'eval_cases.jsonl', issues),
    kb: await kbFiles(kbDir, names, issues),
  };
  if (issues.length > 0) throw new DatasetError(issues);
  return checkDataset(raw);
}
