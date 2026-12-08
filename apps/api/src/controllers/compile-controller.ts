import type { CompileDraftResponse, CompileRefusalResponse, ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { CompileService } from '../services/compile-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toWorkflow } from './workflow-mappers.js';

export interface CompileController {
  compile(
    description: string,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<CompileDraftResponse | CompileRefusalResponse | ErrorBody>>;
}

/** `service` is absent when NL_COMPILER_ENABLED is off: the route answers 404 (REQ-107). */
export function createCompileController(service: CompileService | undefined): CompileController {
  return {
    async compile(description, log, source) {
      if (service === undefined) {
        return toErrorResult({
          code: 'feature_disabled',
          message: 'The NL compiler is off; set NL_COMPILER_ENABLED=true to use it',
        });
      }
      const res = await service.compile(description, log, source);
      if (!res.ok) return toErrorResult(res.error);
      const out = res.value;
      return out.kind === 'draft'
        ? {
            status: SUCCESS_STATUS.compileDraft,
            body: {
              draft: toWorkflow(out.workflow),
              explanation: out.explanation,
              warnings: [...out.warnings],
              // Absent when none were asked, so a response with questions off is as before.
              ...(out.questions.length === 0 ? {} : { questions: [...out.questions] }),
              ...(out.recorded === undefined ? {} : { recorded: out.recorded }),
            },
          }
        : {
            status: SUCCESS_STATUS.compileRefusal,
            body: {
              refusal: { reason: out.reason, missing_capabilities: [...out.missing_capabilities] },
              ...(out.recorded === undefined ? {} : { recorded: out.recorded }),
            },
          };
    },
  };
}
