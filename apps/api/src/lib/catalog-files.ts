import { flagOn, type ResolvedFlag } from '@relay/contract';
import { EXTENSION_CATALOG_FILE, extensionFileWithout, FIRST_PARTY_ORIGINS } from '@relay/engine';

/** The catalog files the api loaded at startup, as read; main.ts passes them (REQ-222). */
export interface CatalogFiles {
  readonly pack: Readonly<Record<string, unknown>>;
  /** Null unless RELAY_EXT_CATALOG is on, as the validator sees it (REQ-207). */
  readonly extension: Readonly<Record<string, unknown>> | null;
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Extension types no worker runs under these flags, so publish must not accept them: without
 * the import flag call_operation (REQ-494), without connections every first-party step (REQ-487, REQ-473), whose credential is always one,
 * and without knowledge bases retrieve (REQ-475).
 */
export function omittedNodeTypes(flags: readonly ResolvedFlag[]): string[] {
  return [
    ...(flagOn(flags, 'RELAY_OPENAPI_IMPORT') ? [] : ['call_operation']),
    ...(flagOn(flags, 'RELAY_CONNECTIONS') ? [] : Object.keys(FIRST_PARTY_ORIGINS)),
    // Without the child-run router nothing would start a parked step's child (REQ-285).
    ...(flagOn(flags, 'RELAY_SUBWORKFLOWS') ? [] : ['call_workflow']),
    ...(flagOn(flags, 'RELAY_KNOWLEDGE_BASE') ? [] : ['retrieve']),
  ];
}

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
