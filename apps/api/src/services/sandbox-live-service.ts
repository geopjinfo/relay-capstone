import { randomUUID } from 'node:crypto';
import type { SimulateRequest } from '@relay/contract';
import type {
  AuditRepository,
  SimulationShortfall,
  SimulationSpendRepository,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { LiveAnswer, LiveBridge, LiveCall } from '../sandbox-worker.js';
import type { AiDefaultRouteService } from './ai-default-route-service.js';
import type { AiRouteService } from './ai-route-service.js';
import { ROUTE_COMPLETE_MAX_CHARS, RouteCompleteRequest } from '../lib/gateway-schemas.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import type { SandboxService, SimulationEvent } from './sandbox-service.js';

/** Model calls one live simulation may make, repairs and retries included (REQ-338). */
export const LIVE_MAX_CALLS = 10;

export interface SandboxLiveService {
  /**
   * A simulation whose ai steps call the real model through the workspace's routes as its run
   * key (REQ-338). Every other step stays simulated. One audit row when any call was made. With
   * the ledger on each answered call is booked as simulation spend, and with budgets on a call is
   * refused unsent while a budget covering it is full (part two).
   */
  simulate(
    workspaceId: string,
    req: SimulateRequest,
    source: AuditSource,
    log: Logger,
  ): Promise<Result<readonly SimulationEvent[]>>;
}

function own(map: Readonly<Record<string, string>> | undefined, id: string): string | undefined {
  return map !== undefined && Object.hasOwn(map, id) ? map[id] : undefined;
}

/** A gateway status that may pass on its own: retried like any transient upstream. */
const transient = (status: number) => status === 429 || status >= 500;

/** `1234567` micro-dollars as `$1.234567`, as the worker words a refused hold. */
function usd(micros: string): string {
  const n = BigInt(micros);
  return `$${(n / 1_000_000n).toString()}.${(n % 1_000_000n).toString().padStart(6, '0')}`;
}

function fullMessage(s: SimulationShortfall): string {
  const name =
    s.scope === 'workspace'
      ? "the workspace's monthly AI budget"
      : s.scope === 'workflow'
        ? `the monthly AI budget of workflow ${s.workflowId}`
        : s.workflowId === ''
          ? 'the AI cap on each run'
          : `the AI cap on each run of workflow ${s.workflowId}`;
  return `${name} is ${usd(s.limitMicros)}, and ${usd(s.spentMicros)} spent and ${usd(
    s.heldMicros,
  )} held by steps running now leave nothing for this simulation's next call`;
}

/** Which of Relay's own books a live simulation's calls go on (part two, D-1937). */
export interface LiveBooks {
  /** RELAY_COST_LEDGER: each answered call is booked as simulation spend. */
  readonly book: boolean;
  /** RELAY_AI_BUDGETS: a call is refused unsent while a budget covering it is full. */
  readonly budgets: boolean;
  readonly uow: (workspaceId: string) => UnitOfWork<{ readonly spend: SimulationSpendRepository }>;
}

export function createSandboxLiveService(deps: {
  readonly sandbox: Pick<SandboxService, 'simulate'>;
  readonly routes: Pick<AiRouteService, 'complete'>;
  readonly defaultRoute: Pick<AiDefaultRouteService, 'get'>;
  readonly uow: (workspaceId: string) => UnitOfWork<{ readonly audit: AuditRepository }>;
  /** Relay's own books for the calls (part two); left out, neither the ledger nor budgets apply. */
  readonly books?: LiveBooks;
  /** A new simulation's id on the books, `run_sim_…`; injectable so tests can name it. */
  readonly newSimulationId?: () => string;
}): SandboxLiveService {
  const newId = deps.newSimulationId ?? (() => `run_sim_${randomUUID().replaceAll('-', '')}`);
  const books = deps.books;
  return {
    async simulate(workspaceId, req, source, log) {
      // The simulation's run id on the books: its calls share it, so a run cap covers them all.
      const simulationId = newId();
      const workflowId = req.definition.id;
      let booked = 0;
      // Read at the first step without its own route, then kept: the default the builder starts
      // new steps on. A simulation whose steps all name a route never reads it.
      let fallback: Promise<Result<string | null>> | undefined;
      const defaultRoute = () => {
        fallback ??= deps.defaultRoute.get(workspaceId).then((res) => {
          // A failed read is tried again by the step's retry, not kept.
          if (!res.ok) fallback = undefined;
          return res.ok ? ok(res.value.route) : res;
        });
        return fallback;
      };
      // 'out' until the gateway answers: a call still out when the simulation ends was sent and
      // may yet be billed, so it is audited as in flight, not as failed (D-1853).
      const calls: { route: string; state: 'out' | 'ok' | 'failed' }[] = [];

      async function complete(call: LiveCall): Promise<LiveAnswer> {
        const named = own(req.definition.ai_routes, call.nodeId);
        // A throw here is a read that failed before anything was sent.
        const stored =
          named === undefined
            ? await defaultRoute().catch(() => {
                // Not kept, like a failed answer, so the step's retry reads it again.
                fallback = undefined;
                return fail('internal_error', 'default route read threw');
              })
            : ok(named);
        if (!stored.ok) {
          return {
            kind: 'failed',
            code: 'upstream_network',
            transient: true,
            message: "the workspace's default route could not be read; try again",
            unsent: true,
          };
        }
        const route = stored.value;
        if (route === null) {
          return {
            kind: 'refused',
            code: 'invalid_request',
            message:
              'this AI step has no route and the workspace has no default route; pick one to use the real model',
            unsent: true,
          };
        }
        const input = RouteCompleteRequest.safeParse({
          messages: call.messages,
          maxTokens: call.maxTokens,
          temperature: call.temperature,
        });
        const chars = call.messages.reduce((n, m) => n + m.content.length, 0);
        // Checked here, so a prompt the gateway would refuse never retries as an outage.
        if (!input.success || chars > ROUTE_COMPLETE_MAX_CHARS) {
          return {
            kind: 'refused',
            code: 'invalid_request',
            message: `the prompt is over the live model's limits (${String(ROUTE_COMPLETE_MAX_CHARS)} characters in all)`,
            unsent: true,
          };
        }
        if (books?.budgets === true) {
          // A read, not a hold: a call is refused only while a budget is already full, so one
          // simulation can pass a budget by its last call at most (D-1937). A failed read sends
          // nothing and retries like an outage, since spend that can't be checked isn't sent.
          let full: SimulationShortfall | null;
          try {
            full = await books
              .uow(workspaceId)
              .transaction(async ({ spend }) => ({
                ok: true as const,
                full: await spend.fullBudget(workflowId, simulationId),
              }))
              .then((r) => r.full);
          } catch (err) {
            log.warn({ err, workspace_id: workspaceId }, 'live simulation budget read failed');
            return {
              kind: 'failed',
              code: 'upstream_network',
              transient: true,
              message: "the workspace's AI budgets could not be read; try again",
              unsent: true,
            };
          }
          if (full !== null) {
            return {
              kind: 'refused',
              code: 'ai_budget_exceeded',
              message: fullMessage(full),
              unsent: true,
            };
          }
        }
        // Counted when sent: a call still out when the simulation ends is billed, so it is audited.
        const sent: (typeof calls)[number] = { route, state: 'out' };
        calls.push(sent);
        let res: Awaited<ReturnType<typeof deps.routes.complete>>;
        try {
          res = await deps.routes.complete(workspaceId, route, input.data);
        } catch (err) {
          // Sent and not answered: a failure to audit, not a call left in flight.
          sent.state = 'failed';
          throw err;
        }
        sent.state = res.ok && res.value.ok ? 'ok' : 'failed';
        if (!res.ok && res.error.code === 'not_found') {
          return {
            kind: 'refused',
            code: 'invalid_request',
            message: `route ${route} does not exist in this workspace`,
          };
        }
        if (!res.ok && res.error.code === 'run_key_missing') {
          return {
            kind: 'refused',
            code: 'ai_run_key_missing',
            message: 'the workspace has no AI run key yet; an admin mints one first',
          };
        }
        if (!res.ok && res.error.code === 'invalid_request') {
          return {
            kind: 'refused',
            code: 'invalid_request',
            message: `the gateway refused the call to route ${route}`,
          };
        }
        if (!res.ok) {
          return {
            kind: 'failed',
            code: 'upstream_network',
            transient: true,
            message: 'the AI gateway could not be reached',
          };
        }
        const answer = res.value;
        if (!answer.ok) {
          return {
            kind: 'failed',
            code: 'upstream_http',
            // The same prompt gets the same oversized answer, so that one never retries.
            transient: answer.error.code !== 'answer_too_large' && transient(answer.status),
            status: answer.status,
            message: `route ${route} answered ${answer.error.code}`,
          };
        }
        if (books?.book === true) {
          const callNo = calls.indexOf(sent) + 1;
          try {
            const added = await books.uow(workspaceId).transaction(async ({ spend }) => ({
              ok: true as const,
              added: await spend.book({
                workflowId,
                simulationId,
                callNo,
                nodeId: call.nodeId,
                route,
                modelReturned: answer.model ?? route,
                promptTokens: answer.usage.prompt,
                completionTokens: answer.usage.completion,
              }),
            }));
            // Counted once committed, so a commit that fails leaves the call unbooked on the row.
            if (added.added) booked += 1;
          } catch (err) {
            // The call is made and billed by the gateway already; the answer still goes back, and
            // the audit row's booked count shows the gap.
            log.error(
              { err, workspace_id: workspaceId, simulation_id: simulationId, call_no: callNo },
              'live simulation call unbooked',
            );
          }
        }
        return {
          kind: 'answer',
          text: answer.text,
          model: answer.model ?? route,
          finishReason: answer.finishReason ?? '',
          usage: answer.usage,
        };
      }

      const bridge: LiveBridge = { maxCalls: LIVE_MAX_CALLS, complete };
      const result = await deps.sandbox.simulate(req, log, bridge);
      if (calls.length > 0) {
        const end = result.ok ? result.value.at(-1) : undefined;
        const summary = {
          calls: calls.length,
          failed_calls: calls.filter((c) => c.state === 'failed').length,
          in_flight: calls.filter((c) => c.state === 'out').length,
          routes: [...new Set(calls.map((c) => c.route))].sort(),
          simulation_id: simulationId,
          ...(books?.book === true ? { booked_calls: booked } : {}),
          ...(end?.type === 'end' ? { end_status: end.status } : {}),
        };
        try {
          await deps.uow(workspaceId).transaction(async ({ audit }) => {
            await recordAudit(audit, source, {
              area: 'workflows',
              action: 'sandbox_live_ai',
              targetType: 'simulation',
              // A simulation stores nothing, so each gets an id only for its audit row.
              targetId: randomUUID(),
              summary,
            });
            return { ok: true as const };
          });
        } catch (err) {
          // The calls are made and billed already; the simulation still answers.
          log.error({ err, workspace_id: workspaceId, ...summary }, 'live simulation unaudited');
        }
      }
      return result;
    },
  };
}
