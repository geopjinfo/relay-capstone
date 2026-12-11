import { createHash, randomBytes } from 'node:crypto';
import { newToken } from '../lib/tokens.js';
import type { Repositories, SampleCaptureRow, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { countingStorage, storageBusy, type StorageGate } from './plan-gate.js';
import { fail, ok, type Result } from './result.js';
import {
  SAMPLE_CAP,
  SAMPLE_TTL_DAYS,
  sampleStorageHeld,
  type SampleRepos,
} from './sample-service.js';

/** A capture URL works for this long after it is opened (REQ-336). */
export const CAPTURE_TTL_SECONDS = 10 * 60;
/** A session's status stays readable this long after it expired, then the next open deletes it. */
export const CAPTURE_KEEP_SECONDS = 24 * 60 * 60;
/** 32 random bytes: 256 bits, past the 128 the requirement asks for. */
const TOKEN_BYTES = 32;
// base64url of 32 bytes, exactly; anything else is answered like a wrong token.
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export type CaptureStatus = 'waiting' | 'captured' | 'expired';

export interface CaptureView extends SampleCaptureRow {
  readonly status: CaptureStatus;
}

export interface OpenedCapture extends CaptureView {
  /** Shown once; only its hash is stored. */
  readonly token: string;
}

/** Builder sample capture sessions (REQ-336): never read by the worker, the hooks or a run. */
export interface SampleCaptureService {
  open(workflowId: string, name: string, source: AuditSource): Promise<Result<OpenedCapture>>;
  get(workflowId: string, captureId: string): Promise<Result<CaptureView>>;
  /**
   * `POST /capture/{token}`: spends the token and writes the body as a trigger sample in one
   * transaction. Every way a token can be wrong (malformed, unknown, spent, expired) is the same
   * not_found, so the answer tells a stranger nothing.
   */
  receive(token: string, body: Record<string, unknown>): Promise<Result<null>>;
}

const hashOf = (token: string): Buffer => createHash('sha256').update(token).digest();
const writer = (s: AuditSource): string | null =>
  s.actorId === null ? s.actorType : `${s.actorType}:${s.actorId}`;
const noCapture = <T>() => fail<T>('not_found', 'No capture session is waiting at this address');

export function statusOf(row: SampleCaptureRow, now: Date): CaptureStatus {
  if (row.sampleId !== null) return 'captured';
  return row.expiresAt.getTime() > now.getTime() ? 'waiting' : 'expired';
}

export function createSampleCaptureService(deps: {
  readonly uow: UnitOfWork<Pick<Repositories, 'sampleCaptures'> & SampleRepos>;
  readonly now?: () => Date;
  /** Multi mode (REQ-752 part four, D-2322): a captured sample counts against storage_bytes. */
  readonly planStorage?: StorageGate;
}): SampleCaptureService {
  const { uow, planStorage } = deps;
  const now = deps.now ?? (() => new Date());
  const view = (row: SampleCaptureRow): CaptureView => ({ ...row, status: statusOf(row, now()) });
  return {
    open: (workflowId, name, source) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) {
          return fail<OpenedCapture>('not_found', `Workflow ${workflowId} not found`);
        }
        await repos.sampleCaptures.purgeExpired(workflowId, CAPTURE_KEEP_SECONDS);
        const token = newToken(TOKEN_BYTES);
        const row = await repos.sampleCaptures.create(
          workflowId,
          {
            id: `cap_${randomBytes(12).toString('hex')}`,
            tokenHash: hashOf(token),
            name,
            createdBy: writer(source),
          },
          CAPTURE_TTL_SECONDS,
        );
        return ok({ ...view(row), token });
      }),

    get: (workflowId, captureId) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) {
          return fail<CaptureView>('not_found', `Workflow ${workflowId} not found`);
        }
        const row = await repos.sampleCaptures.get(workflowId, captureId);
        return row === null
          ? fail<CaptureView>('not_found', `Workflow ${workflowId} has no capture ${captureId}`)
          : ok(view(row));
      }),

    receive: async (token, body) => {
      if (!TOKEN.test(token)) return noCapture<null>();
      const sampleId = `smp_${randomBytes(12).toString('hex')}`;
      return countingStorage(planStorage, (admitted) =>
        uow.transaction(async (repos): Promise<Result<null>> => {
          // The spend stays ahead of the storage scan: only the token names the workflow and org.
          const spent = await repos.sampleCaptures.spend(hashOf(token), sampleId);
          if (spent === null) return noCapture<null>();
          // The sender holds only the URL, so it learns that storage is full but not the org's
          // numbers; the builder sees those on the usage page. No warning header for the same reason.
          const held = await sampleStorageHeld(repos, planStorage, body, undefined, admitted);
          if (!held.ok) {
            return fail<null>(
              'plan_limit_reached',
              "This organization's plan has no storage left for this sample; the address works again once there is room",
              [
                {
                  code: 'plan_limit_reached',
                  path: 'plan.limits.storage_bytes',
                  message: 'storage limit reached',
                },
              ],
            );
          }
          await repos.samples.purgeExpired(spent.workflowId);
          // A failure rolls the spend back too, so the URL still works once there's room.
          if ((await repos.samples.count(spent.workflowId)) >= SAMPLE_CAP) {
            return fail<null>(
              'sample_limit_reached',
              `This workflow already has ${String(SAMPLE_CAP)} samples and pins`,
            );
          }
          await repos.samples.create(
            spent.workflowId,
            {
              id: sampleId,
              name: spent.name,
              data: body,
              // A real request is personal data until someone says otherwise.
              containsPersonalData: true,
              sourceRunId: null,
              createdBy: spent.createdBy,
            },
            SAMPLE_TTL_DAYS,
          );
          return ok(null);
        }),
      ).catch((err: unknown) => storageBusy<null>(err));
    },
  };
}
