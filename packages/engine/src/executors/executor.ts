import type { StepType } from '../catalog/catalog.js';
import type { PlannedStep } from '../planner/plan-next-step.js';
import type { AiProvider, AiRoute } from '../ports/ai-provider.js';
import type { StepResult } from '../types.js';
import type { ModelPin } from './node-models.js';
import type { RunRuntimeLimits } from '../plans/runtime-limits.js';

export interface ExecutionContext {
  /** 1-based; a re-send of a dispatching row keeps its attempt (SAD section 8). */
  readonly attempt: number;
  /** Aborted on lease loss or shutdown; every outbound call passes it on. */
  readonly signal: AbortSignal;
  /**
   * Tokens the run may still spend on AI, when `limits.max_ai_tokens` is enforced
   * (RELAY_ENFORCE_LIMITS, REQ-234); absent means no cap.
   */
  readonly aiTokensLeft?: number;
  /** The run's `trace_id`, when it has one; the ai executor passes it to the provider (REQ-419). */
  readonly traceId?: string;
  /** The run's pinned per-node models (REQ-289, D-1506); set only with RELAY_AI_NODE_MODELS on. */
  readonly nodeModels?: ModelPin;
  /** The run's created_at in epoch ms: a seeded code step's fixed clock, the same on every attempt (REQ-497). */
  readonly runCreatedAtMs?: number;
  /** The org plan's runtime limits the run was created with (REQ-765); absent means none. */
  readonly runtimeLimits?: RunRuntimeLimits;
  /**
   * An hmac connection's signing key for this call only (REQ-465). Set by the worker after it
   * opened the pinned version; never stored, logged or traced.
   */
  readonly signing?: RequestSigning;
  /**
   * The route an `ai` step calls, with the workspace's run key (REQ-416). Set by the worker for a
   * node the snapshot's `ai_routes` names; never stored, logged or traced.
   */
  readonly aiRoute?: AiRoute;
  /**
   * The provider for this step instead of the executor's own: in multi mode, the tenant mock for
   * an org whose plan doesn't include the operator's key (REQ-754). Never set in single mode.
   */
  readonly aiProvider?: AiProvider;
  /** The snapshot set `ai_cache`: an `ai` step's first call may be answered from the cache (REQ-422). */
  readonly aiCache?: boolean;
  /**
   * The run's workspace: where a call_operation step reads its pinned operation (REQ-494) and a
   * retrieve step its knowledge base (REQ-475).
   */
  readonly workspaceId?: string;
}

/** How an `http_request` signs the bytes it sends with an hmac connection (REQ-465, D-1277). */
export interface RequestSigning {
  /** The header the signature goes in, as the connection names it. */
  readonly header: string;
  readonly algorithm: 'sha256' | 'sha512';
  readonly encoding: 'hex' | 'base64';
  readonly key: string;
}

export interface NodeExecutor {
  readonly type: StepType;
  execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult>;
}

/** The static next edge, for every node type except condition. */
export function nextOf(step: PlannedStep): string | null {
  return step.node.next ?? null;
}
