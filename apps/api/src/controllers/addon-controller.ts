import {
  ADDON_PROMPT_MAX,
  type DemoAddons,
  type DemoChatResponse,
  type DemoCompileResponse,
  type ErrorBody,
} from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { ByokModel, ByokService } from '../services/byok-service.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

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
    if (!on.ok) return toErrorResult(on.error);
    const slot = service.admit(caller.limitKeys);
    if (!slot.ok) return toErrorResult(slot.error);
    try {
      const res = await call(on.value);
      return res.ok
        ? { status, body: res.value, headers: { 'cache-control': 'no-store' } }
        : toErrorResult(res.error);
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
          prompt_max: ADDON_PROMPT_MAX,
          calls_per_hour: s.callsPerHour,
        },
      };
    },
    compile: async (caller, description, log) =>
      // Checked before a slot is taken, so a server without the compiler costs nobody a call.
      !service.compilerOn
        ? toErrorResult({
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
