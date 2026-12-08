import { z } from 'zod';
import { JsonObject } from './common.js';

/** One sample's or pin's data as compact JSON; a whole trigger body fits, a database dump doesn't. */
export const SAMPLE_DATA_MAX_BYTES = 256 * 1_024;
const utf8 = new TextEncoder();

const SampleData = JsonObject.refine(
  (d) => utf8.encode(JSON.stringify(d)).length <= SAMPLE_DATA_MAX_BYTES,
  { error: 'the sample is over 256 KiB as JSON' },
);
const SampleName = z.string().trim().min(1).max(120);

export const SampleSummary = z.strictObject({
  id: z.string(),
  /** `trigger`: a named trigger body. `pin`: a step's pinned output, used only by tests. */
  kind: z.enum(['trigger', 'pin']),
  node_id: z.string().nullable(),
  name: z.string(),
  contains_personal_data: z.boolean(),
  /** The run a sample was copied from, if any. */
  source_run_id: z.string().nullable(),
  created_by: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  /** Gone after this; every save restarts the clock. */
  expires_at: z.string(),
});
export type SampleSummary = z.infer<typeof SampleSummary>;

export const Sample = SampleSummary.extend({ data: JsonObject });
export type Sample = z.infer<typeof Sample>;

/** `GET /workflows/{id}/samples` (REQ-334): trigger samples first, then pins, without data. */
export const SampleList = z.strictObject({ samples: z.array(SampleSummary) });
export type SampleList = z.infer<typeof SampleList>;

/**
 * `POST /workflows/{id}/samples`. To use a past run's input, the editor reads the run with
 * `runs:read` and sends its input here with `source_run_id`; the run must be this workflow's.
 */
export const SampleCreateRequest = z.strictObject({
  name: SampleName,
  data: SampleData,
  /** Defaults to true: samples usually copy real inputs. */
  contains_personal_data: z.boolean().optional(),
  source_run_id: z.string().min(1).max(200).optional(),
});
export type SampleCreateRequest = z.infer<typeof SampleCreateRequest>;

export const SampleUpdateRequest = z.strictObject({
  name: SampleName,
  data: SampleData,
  contains_personal_data: z.boolean(),
});
export type SampleUpdateRequest = z.infer<typeof SampleUpdateRequest>;

/** `PUT /workflows/{id}/pins/{nodeId}`: the step's example output for tests. */
export const PinRequest = z.strictObject({ data: SampleData });
export type PinRequest = z.infer<typeof PinRequest>;

export const SampleParams = z.strictObject({
  workflowId: z.string().min(1),
  sampleId: z.string().min(1),
});
/**
 * A pin may name a step only the editor's draft has so far, so the id is bounded but not checked
 * against the stored definition; the simulator ignores pins for steps it doesn't run.
 */
export const PinParams = z.strictObject({
  workflowId: z.string().min(1),
  nodeId: z.string().min(1).max(200),
});

/** `POST /workflows/{id}/sample-captures` (REQ-336): what to call the sample the capture writes. */
export const SampleCaptureCreateRequest = z.strictObject({ name: SampleName });
export type SampleCaptureCreateRequest = z.infer<typeof SampleCaptureCreateRequest>;

/** A capture session: waiting for its one request, captured into a sample, or expired unused. */
export const SampleCapture = z.strictObject({
  id: z.string(),
  name: z.string(),
  status: z.enum(['waiting', 'captured', 'expired']),
  created_by: z.string().nullable(),
  created_at: z.string(),
  expires_at: z.string(),
  /** The trigger sample the request became; null until it arrives. */
  sample_id: z.string().nullable(),
});
export type SampleCapture = z.infer<typeof SampleCapture>;

/** The new session, with its URL. The token is shown here once; Relay keeps only its hash. */
export const SampleCaptureOpened = SampleCapture.extend({
  token: z.string(),
  /** `/capture/{token}`, to send the sample request to. */
  path: z.string(),
});
export type SampleCaptureOpened = z.infer<typeof SampleCaptureOpened>;

export const SampleCaptureParams = z.strictObject({
  workflowId: z.string().min(1),
  captureId: z.string().min(1),
});

/** Bounded but not checked here: a malformed token is answered like a wrong one. */
export const CaptureParams = z.strictObject({ token: z.string().min(1).max(200) });

/** `POST /capture/{token}`: the request body, saved as the sample's data. */
export const CaptureBody = SampleData;

/** The sender learns only that its request was kept, nothing about the workflow. */
export const CaptureReceipt = z.strictObject({ captured: z.literal(true) });
export type CaptureReceipt = z.infer<typeof CaptureReceipt>;
