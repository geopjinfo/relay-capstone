import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

/** Ajv for draft 2020-12, shared by the publish check and the AI node so both read a schema the same way. */
export function createAjv(): Ajv2020 {
  // strictSchema rejects unknown keywords (a typo like "requried"); strictTypes and strictTuples are off, since they only warn about legal schemas.
  const ajv = new Ajv2020({
    allErrors: true,
    strictSchema: true,
    strictTypes: false,
    strictTuples: false,
  });
  // ajv-formats is CommonJS; under NodeNext its default import is the module, which carries the plugin as .default.
  addFormats.default(ajv);
  return ajv;
}
