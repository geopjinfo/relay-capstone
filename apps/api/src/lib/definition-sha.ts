import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-json.js';

/** The sha256 of a definition's canonical JSON, so key order never changes it (REQ-591). */
export const definitionSha256 = (definition: unknown): string =>
  createHash('sha256').update(canonicalJson(definition)).digest('hex');
