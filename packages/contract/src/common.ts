import { z } from 'zod';

/** RFC 3339 in UTC with a `Z`, milliseconds optional (REQ-081). */
export const Timestamp = z.iso.datetime({ offset: false, local: false });

/** Every duration on the wire is whole milliseconds in a field ending `_ms` (REQ-081). */
export const DurationMs = z.int().nonnegative();

/** Any JSON object: trigger input, webhook bodies, step input and output. Only ever data (D-008). */
export const JsonObject = z.record(z.string(), z.unknown());
