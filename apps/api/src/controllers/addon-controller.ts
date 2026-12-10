import type { DemoAddons, DemoChatResponse, DemoCompileResponse, ErrorBody } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { ByokModel, ByokService } from '../services/byok-service.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import type { ServiceFailure } from '../services/result.js';

const NO_STORE = { 'cache-control': 'no-store' } as const;

/** Every answer of these routes, refusals too, is for this caller only and never cached. */
function refused(failure: ServiceFailure): HttpResult<ErrorBody> {
  const res = toErrorResult(failure);
  return { ...res, headers: { ...res.headers, ...NO_STORE } };
}

/** Who is calling, as the limits count them: a visitor or a user, and an address bucket. */
export interface AddonCaller {
  readonly limitKeys: readonly string[];
  readonly providerKey: string | undefined;
  readonly model: string;
}

export interface AddonController {
  addons(): HttpResult<DemoAddons>;
  compile(
    caller: AddonCaller,
    description: string,
    log: Logger,
  ): Promise<HttpResult<DemoCompileResponse | ErrorBody>>;
  chat(
    caller: AddonCaller,
    prompt: string,
    log: Logger,
  ): Promise<HttpResult<DemoChatResponse | ErrorBody>>;
}

/**
 * The add-ons on the caller's own key (REQ-653). Each call checks the key's shape and the model,
 * then takes a slot (in-flight and hourly), and gives it back however the call ends.
 */
export function createAddonController(service: ByokService): AddonController {
  const run = async <T>(
    caller: AddonCaller,
    call: (on: ByokModel) => Promise<Result<T>>,
    status: number,
  ): Promise<HttpResult<T | ErrorBody>> => {
    const on = service.modelFor(caller.providerKey, caller.model);
    if (!on.ok) return refused(on.error);
    const slot = service.admit(caller.limitKeys);
    if (!slot.ok) return refused(slot.error);
    try {
      const res = await call(on.value);
      return res.ok ? { status, body: res.value, headers: NO_STORE } : refused(res.error);
    } finally {
      slot.value();
    }
  };

  return {
    addons() {
      const s = service.settings;
      return {
        status: SUCCESS_STATUS.addons,
        body: {
          models: [...s.models],
          compiler: service.compilerOn,
          gateway: true,
          prompt_max: service.promptMax,
          calls_per_hour: s.callsPerHour,
        },
      };
    },
    compile: async (caller, description, log) =>
      // Checked before a slot is taken, so a server without the compiler costs nobody a call.
      !service.compilerOn
        ? refused({
            code: 'feature_disabled',
            message: 'The NL compiler is not offered on this server',
          })
        : run(
            caller,
            (on) => service.compileDraft(on, description, log),
            SUCCESS_STATUS.addonCompile,
          ),
    chat: (caller, prompt, log) =>
      run(caller, (on) => service.chat(on, prompt, log), SUCCESS_STATUS.addonChat),
  };
}
