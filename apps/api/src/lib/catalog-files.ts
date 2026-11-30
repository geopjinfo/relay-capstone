import { EXTENSION_CATALOG_FILE } from '@relay/engine';
import type { CatalogFiles } from '../controllers/catalog-controller.js';

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * What `GET /catalog` serves: the pack file exactly as parsed, and the extension file only when
 * the validator loaded it, so the endpoint never lists a type publish would refuse (REQ-222).
 */
export function catalogFilesFor(pack: unknown, extensionLoaded: boolean): CatalogFiles {
  if (!isObject(pack)) throw new Error('the pack catalog file is not a JSON object');
  return { pack, extension: extensionLoaded ? EXTENSION_CATALOG_FILE : null };
}
