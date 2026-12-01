import { z } from 'zod';

// Postgres text refuses U+0000; refuse it here so it's a 400, not a failed insert.
export const NO_NUL = new RegExp('^[^\\0]*$');

const Id = z.string().min(1).max(100).regex(NO_NUL);

// A Relay template renders a list as its JSON text (D-055), so a workflow can only pass one on
// as a string (D-616). Text that isn't JSON stays a string and fails the array check.
const fromJsonText = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    if (err instanceof SyntaxError) return value;
    throw err;
  }
};

/** Up to `max` ids, as a list or as the JSON text of one. */
export const idList = (max: number) =>
  z.preprocess(
    fromJsonText,
    z
      .array(Id)
      .max(max)
      .readonly()
      .meta({ description: 'A list of ids, or a string holding that list as JSON' }),
  );
