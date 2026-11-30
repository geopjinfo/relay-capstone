import type { CatalogResponse } from '@relay/contract';
import { SUCCESS_STATUS, type HttpResult } from './http-result.js';

/** The catalog files the api loaded at startup, as read; main.ts passes them (REQ-222). */
export interface CatalogFiles {
  readonly pack: Readonly<Record<string, unknown>>;
  /** Null unless RELAY_EXT_CATALOG is on, as the validator sees it (REQ-207). */
  readonly extension: Readonly<Record<string, unknown>> | null;
}

export interface CatalogController {
  get(): HttpResult<CatalogResponse>;
}

export function createCatalogController(files: CatalogFiles): CatalogController {
  // Built once: the files never change while the process runs.
  const body: CatalogResponse = {
    pack: { ...files.pack },
    extension: files.extension === null ? null : { ...files.extension },
  };
  return { get: () => ({ status: SUCCESS_STATUS.catalog, body }) };
}
