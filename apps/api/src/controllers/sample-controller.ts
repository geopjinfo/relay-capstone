import type {
  ErrorBody,
  PinRequest,
  Sample,
  SampleCreateRequest,
  SampleList,
  SampleSummary,
  SampleUpdateRequest,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import { planWarningHeader } from '../services/plan-gate.js';
import type {
  SampleService,
  SampleSummaryView as SampleSummaryRow,
  SampleView as SampleRow,
  SavedSample,
} from '../services/sample-service.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

/** Builder samples and pins (REQ-334). */
export interface SampleController {
  list(workflowId: string): Res<SampleList>;
  get(workflowId: string, sampleId: string): Res<Sample>;
  create(workflowId: string, body: SampleCreateRequest, source: AuditSource): Res<Sample>;
  update(workflowId: string, sampleId: string, body: SampleUpdateRequest): Res<Sample>;
  remove(workflowId: string, sampleId: string): Res<null>;
  putPin(workflowId: string, nodeId: string, body: PinRequest, source: AuditSource): Res<Sample>;
  removePin(workflowId: string, nodeId: string): Res<null>;
}

function toSummary(r: SampleSummaryRow): SampleSummary {
  return {
    id: r.id,
    kind: r.kind,
    node_id: r.nodeId,
    name: r.name,
    contains_personal_data: r.containsPersonalData,
    source_run_id: r.sourceRunId,
    created_by: r.createdBy,
    created_at: r.createdAt.toISOString(),
    updated_at: r.updatedAt.toISOString(),
    expires_at: r.expiresAt.toISOString(),
  };
}

// Controllers may import engine types only, so the shared isJsonObject is out of reach here.
const isStoredObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// Stored through the contract's object check, so anything else is a hand edit; show it as empty.
const toSample = (r: SampleRow): Sample => ({
  ...toSummary(r),
  data: isStoredObject(r.data) ? r.data : {},
});

const answer = <T, B>(
  status: number,
  res: Result<T>,
  map: (v: T) => B,
): HttpResult<B | ErrorBody> =>
  res.ok ? { status, body: map(res.value) } : toErrorResult(res.error);

/** A save, with the plan's storage warning as a header when it crossed 80% (REQ-752). */
const saved = (status: number, res: Result<SavedSample>): HttpResult<Sample | ErrorBody> => {
  if (!res.ok) return toErrorResult(res.error);
  const { planWarning } = res.value;
  return {
    status,
    body: toSample(res.value),
    ...(planWarning === undefined ? {} : { headers: planWarningHeader(planWarning) }),
  };
};

export function createSampleController(service: SampleService): SampleController {
  return {
    list: async (id) =>
      answer(SUCCESS_STATUS.listSamples, await service.list(id), (rows) => ({
        samples: rows.map(toSummary),
      })),
    get: async (id, sampleId) =>
      answer(SUCCESS_STATUS.getSample, await service.get(id, sampleId), toSample),
    create: async (id, body, source) =>
      saved(
        SUCCESS_STATUS.createSample,
        await service.create(
          id,
          {
            name: body.name,
            data: body.data,
            containsPersonalData: body.contains_personal_data ?? true,
            sourceRunId: body.source_run_id ?? null,
          },
          source,
        ),
      ),
    update: async (id, sampleId, body) =>
      saved(
        SUCCESS_STATUS.updateSample,
        await service.update(id, sampleId, {
          name: body.name,
          data: body.data,
          containsPersonalData: body.contains_personal_data,
        }),
      ),
    remove: async (id, sampleId) =>
      answer(SUCCESS_STATUS.deleteSample, await service.remove(id, sampleId), () => null),
    putPin: async (id, nodeId, body, source) =>
      saved(SUCCESS_STATUS.putPin, await service.putPin(id, nodeId, body.data, source)),
    removePin: async (id, nodeId) =>
      answer(SUCCESS_STATUS.deletePin, await service.removePin(id, nodeId), () => null),
  };
}
