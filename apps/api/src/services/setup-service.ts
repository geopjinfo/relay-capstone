import { randomUUID } from 'node:crypto';
import {
  SetupState,
  type SetupResponse,
  type SetupWrite,
  type WorkflowChoice,
} from '@relay/contract';
import type { Repositories, SettingsRepository, UnitOfWork } from '@relay/db';
import { DEFAULT_REDACTION, type WorkflowDefinition } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { planAdmits, type PlanRepositories } from './plan-gate.js';
import { fail, ok } from './result.js';

// Only what setup touches, so a test can fake it without a full repository set.
export interface SetupRepos extends PlanRepositories {
  readonly audit: Pick<Repositories['audit'], 'append'>;
  readonly workflows: Pick<Repositories['workflows'], 'listPage' | 'create'>;
  readonly settings: Pick<SettingsRepository, 'get' | 'put'>;
}
type Progress = SetupState & { version: number };
const KEY = 'first_run_setup';
const INITIAL: Progress = {
  name: 'Default workspace',
  step: 'name',
  paused: false,
  version: 0,
  workflow_id: null,
};

async function readProgress(
  { settings, workflows }: SetupRepos,
  owner: boolean,
): Promise<Progress | null> {
  const stored = await settings.get(KEY);
  if (stored !== undefined) return { ...SetupState.parse(stored.value), version: stored.version };
  if (!owner) return null;
  const existing = await workflows.listPage({ limit: 1 });
  return existing.workflows.length === 0 ? INITIAL : null;
}

function view(state: Progress | null, owner: boolean): SetupResponse {
  if (state === null) return { name: INITIAL.name, progress: null };
  const { name, ...progress } = state;
  return { name, progress: owner ? progress : null };
}

function starter(choice: WorkflowChoice): WorkflowDefinition {
  const showcase = choice === 'showcase';
  return {
    id: `wf_${randomUUID()}`,
    name: showcase ? 'Showcase: choose a path' : 'Untitled workflow',
    trigger: { type: 'manual' },
    entry: showcase ? 'choose_path' : '',
    limits: { max_steps: 10 },
    nodes: showcase
      ? [
          {
            id: 'choose_path',
            type: 'condition',
            params: { left: 'showcase', op: 'equals', right: 'showcase' },
            on_true: 'short_wait',
            on_false: 'long_wait',
          },
          { id: 'short_wait', type: 'delay', params: { seconds: 1 }, next: null },
          { id: 'long_wait', type: 'delay', params: { seconds: 5 }, next: null },
        ]
      : [],
  };
}

// Back keeps the saved name, so the first step shows what was typed (D-2389).
const PREVIOUS: Partial<Record<SetupState['step'], SetupState['step']>> = {
  sign_in: 'name',
  invite: 'sign_in',
  workflow: 'invite',
};

function advance(state: SetupState, write: SetupWrite): SetupState | null {
  if (state.step === 'complete') return null;
  if (state.paused) return write.action === 'resume' ? { ...state, paused: false } : null;
  switch (write.action) {
    case 'resume':
      return null;
    case 'skip':
      return { ...state, paused: true };
    case 'name':
      return state.step === 'name' ? { ...state, name: write.name, step: 'sign_in' } : null;
    case 'check_sign_in':
      return state.step === 'sign_in' ? { ...state, step: 'invite' } : null;
    case 'continue':
      return state.step === 'invite' ? { ...state, step: 'workflow' } : null;
    case 'finish':
      return state.step === 'workflow' ? { ...state, step: 'complete' } : null;
    case 'back': {
      const step = PREVIOUS[state.step];
      return step === undefined ? null : { ...state, step };
    }
  }
}

function conflict() {
  return fail('revision_conflict', 'Setup changed. Read the current step and try again.');
}

export function createSetupService(
  uow: UnitOfWork<SetupRepos>,
  /** Multi mode (REQ-752, D-2183): the starter workflow counts against the org plan's workflows. */
  opts: { readonly planLimits?: true } = {},
) {
  return {
    get: (owner: boolean) =>
      uow.transaction(async (repos) => ok(view(await readProgress(repos, owner), owner))),
    put: (write: SetupWrite, userId: string, source: AuditSource, log: Logger) =>
      uow.transaction(async (repos) => {
        const current = await readProgress(repos, true);
        if (current === null || current.version !== write.version) return conflict();
        const { version, ...state } = current;
        const next = advance(state, write);
        if (next === null) return conflict();
        const workflow = write.action === 'finish' ? starter(write.choice) : null;
        if (workflow !== null && opts.planLimits === true) {
          const planned = await planAdmits(repos, 'workflows', log);
          if (!planned.ok) return planned;
        }
        const value = { ...next, workflow_id: workflow?.id ?? null };
        const saved = await repos.settings.put(KEY, version, value, userId);
        if (saved === undefined) return conflict();
        if (workflow !== null) {
          // The wizard only runs under production, so its starter gets production's masking too (REQ-571).
          const created = await repos.workflows.create(
            workflow.redaction === undefined
              ? { ...workflow, redaction: { patterns: [...DEFAULT_REDACTION.patterns] } }
              : workflow,
          );
          if (created.kind !== 'created') return conflict();
          await recordAudit(repos.audit, source, {
            area: 'workflows',
            action: 'created',
            targetType: 'workflow',
            targetId: workflow.id,
            summary: { after: { name: workflow.name, status: 'draft' } },
          });
        }
        await recordAudit(repos.audit, source, {
          area: 'data',
          action: 'setting_changed',
          targetType: 'setting',
          targetId: KEY,
          summary: { step: next.step, paused: next.paused, version: saved.after.version },
        });
        const { name, ...progress } = value;
        return ok({ name, progress: { ...progress, version: saved.after.version } });
      }),
  };
}
