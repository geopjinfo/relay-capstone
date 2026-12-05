import type { CatalogResponse, CatalogUi } from '@relay/contract';
import type { Cache } from '@relay/platform';
import { deriveCatalog } from '../lib/catalog-schema.js';
import type { CatalogFiles } from '../lib/catalog-files.js';
import { CATALOG_UI } from '../lib/catalog-ui.js';
import { SUCCESS_STATUS, type HttpResult } from './http-result.js';

export type { CatalogFiles } from '../lib/catalog-files.js';

export interface CatalogController {
  get(): HttpResult<CatalogResponse>;
}

export function createCatalogController(
  files: CatalogFiles,
  cache: Cache<CatalogResponse>,
  ui: CatalogUi = CATALOG_UI,
): CatalogController {
  function populate(): CatalogResponse {
    const body: CatalogResponse = {
      pack: { ...files.pack },
      extension: files.extension === null ? null : { ...files.extension },
      ...deriveCatalog(files.pack, files.extension, ui),
    };
    cache.put('catalog', body);
    return body;
  }
  // Build at startup so a bad catalog still fails before the server takes requests.
  populate();
  return {
    get: () => ({ status: SUCCESS_STATUS.catalog, body: cache.get('catalog') ?? populate() }),
  };
}
