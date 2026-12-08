import { createContext, useContext } from 'react';
import type { MarkFiles } from '../components/integration-mark.js';

/**
 * The builder's lookup of imported integrations' uploaded marks (REQ-511); null outside the
 * builder, where cards keep the monogram.
 */
export const ImportedMarksContext = createContext<
  ((integration: string) => MarkFiles | null) | null
>(null);

/** A `call_operation` step's uploaded mark, or null; other steps' vendors ship no files. */
export function useStepMarkFiles(
  type: string | null | undefined,
  vendor: string | null | undefined,
): MarkFiles | null {
  const lookup = useContext(ImportedMarksContext);
  if (lookup === null || type !== 'call_operation' || vendor === null || vendor === undefined)
    return null;
  return lookup(vendor);
}
