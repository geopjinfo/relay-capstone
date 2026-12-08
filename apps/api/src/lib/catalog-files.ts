import { EXTENSION_CATALOG_FILE, extensionFileWithout } from '@relay/engine';

/** The catalog files the api loaded at startup, as read; main.ts passes them (REQ-222). */
export interface CatalogFiles {
  readonly pack: Readonly<Record<string, unknown>>;
  /** Null unless RELAY_EXT_CATALOG is on, as the validator sees it (REQ-207). */
  readonly extension: Readonly<Record<string, unknown>> | null;
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * What `GET /catalog` serves: the pack file exactly as parsed, and the extension file only when
 * the validator loaded it, so the endpoint never lists a type publish would refuse (REQ-222).
 */
export function catalogFilesFor(
  pack: unknown,
  extensionLoaded: boolean,
  omitNodeTypes: readonly string[] = [],
): CatalogFiles {
  if (!isObject(pack)) throw new Error('the pack catalog file is not a JSON object');
  if (!extensionLoaded) return { pack, extension: null };
  const extension = extensionFileWithout(EXTENSION_CATALOG_FILE, omitNodeTypes);
  if (!isObject(extension)) throw new Error('the extension catalog file is not a JSON object');
  return { pack, extension };
}
