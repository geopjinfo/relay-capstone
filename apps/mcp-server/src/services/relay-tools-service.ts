import type { Run } from '@relay/contract';
import type { ApiResult, RelayApi } from '../api-client/relay-api.js';

/** What `get_run` shows: ids and statuses only, never inputs, outputs or model text (REQ-133). */
export interface RunView {
  readonly run_id: string;
  readonly workflow_id: string;
  readonly status: Run['status'];
  readonly error_code: string | null;
  readonly steps: readonly {
    readonly node_id: string;
    readonly type: string;
    readonly status: string;
  }[];
  /** Where a person decides, when the run waits on one. */
  readonly approve_in_console?: string;
}

export interface WorkflowView {
  readonly id: string;
  readonly name: string;
  readonly trigger_type: string;
}

export type ToolOutcome<T> = ApiResult<T>;

const refused = (code: string, message: string) => ({ ok: false as const, code, message });

export interface RelayToolsDeps {
  readonly api: RelayApi;
  readonly consoleUrl: string | undefined;
  /** Empty: every published workflow. */
  readonly workflowAllowlist: readonly string[];
}

export function runView(run: Run, consoleUrl: string | undefined): RunView {
  return {
    run_id: run.run_id,
    workflow_id: run.workflow_id,
    status: run.status,
    error_code: run.error?.code ?? null,
    steps: run.steps.map((s) => ({ node_id: s.node_id, type: s.type, status: s.status })),
    ...(run.status === 'waiting_approval' && consoleUrl !== undefined
      ? { approve_in_console: `${consoleUrl}#/runs/${encodeURIComponent(run.run_id)}` }
      : {}),
  };
}

export function createRelayToolsService(deps: RelayToolsDeps) {
  const allowed = (workflowId: string): boolean =>
    deps.workflowAllowlist.length === 0 || deps.workflowAllowlist.includes(workflowId);
  const notListed = (what: string) =>
    refused('not_allowed', `${what} is not on this server's workflow allowlist`);

  // A run of a workflow off the allowlist is answered as if it doesn't exist, so the server
  // doesn't confirm which run ids are real.
  async function readAllowedRun(runId: string): Promise<ToolOutcome<Run>> {
    const run = await deps.api.getRun(runId);
    // Worded as the api words a missing run.
    if (run.ok && !allowed(run.value.workflow_id))
      return refused('not_found', `Run ${runId} not found`);
    return run;
  }

  return {
    async listWorkflows(): Promise<ToolOutcome<readonly WorkflowView[]>> {
      const list = await deps.api.listWorkflows();
      if (!list.ok) return list;
      return {
        ok: true,
        value: list.value
          .filter((w) => w.status === 'published' && allowed(w.id))
          .map((w) => ({ id: w.id, name: w.name, trigger_type: w.trigger_type })),
      };
    },

    async startRun(
      workflowId: string,
      input: Readonly<Record<string, unknown>>,
    ): Promise<ToolOutcome<{ run_id: string }>> {
      if (!allowed(workflowId)) return notListed(`workflow ${workflowId}`);
      const started = await deps.api.startRun(workflowId, input);
      return started.ok ? { ok: true, value: { run_id: started.value.run_id } } : started;
    },

    async getRun(runId: string): Promise<ToolOutcome<RunView>> {
      const run = await readAllowedRun(runId);
      return run.ok ? { ok: true, value: runView(run.value, deps.consoleUrl) } : run;
    },

    async cancelRun(runId: string): Promise<ToolOutcome<{ run_id: string; status: string }>> {
      if (deps.workflowAllowlist.length > 0) {
        const run = await readAllowedRun(runId);
        if (!run.ok) return run;
      }
      const cancelled = await deps.api.cancelRun(runId);
      return cancelled.ok
        ? { ok: true, value: { run_id: runId, status: cancelled.value.status } }
        : cancelled;
    },
  };
}

export type RelayToolsService = ReturnType<typeof createRelayToolsService>;
