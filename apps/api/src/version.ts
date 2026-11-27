import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * The api package's version, shown in the OpenAPI document. Read relative to this file, which
 * sits one level under the package in both `src/` and `dist/`.
 */
export function readApiVersion(): string {
  const raw: unknown = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  return z.object({ version: z.string().min(1) }).parse(raw).version;
}
