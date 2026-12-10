import { describe, expect, it } from 'vitest';
import {
  extensionRefusal,
  runRuntimeLimitsSchema,
  typesOutsidePlan,
} from '../../../src/plans/runtime-limits.js';

const EXTENSION = new Set(['code', 'send_email']);

describe('run runtime limits (REQ-765)', () => {
  it('REQ-765: an extension type the plan leaves out is refused; listed, pack and unlisted plans run', () => {
    const plan = { extension_nodes: ['send_email'] };
    expect(extensionRefusal('code', EXTENSION, plan)).toBe(
      "The org's plan does not include code steps",
    );
    expect(extensionRefusal('send_email', EXTENSION, plan)).toBeNull();
    // The pack's own types are never the plan's to remove.
    expect(extensionRefusal('http_request', EXTENSION, { extension_nodes: [] })).toBeNull();
    expect(extensionRefusal('code', EXTENSION, {})).toBeNull();
    expect(extensionRefusal('code', EXTENSION, undefined)).toBeNull();
  });

  it("REQ-765: a run's stamp reads only the runtime keys, each as the plan bounds it", () => {
    expect(runRuntimeLimitsSchema.safeParse({ code_step_time_ms: 100 }).success).toBe(true);
    // A key this release doesn't know is dropped, so a newer stamp never wedges an older worker.
    const read = runRuntimeLimitsSchema.parse({ code_step_time_ms: 100, later_key: 5 });
    expect(read.code_step_time_ms).toBe(100);
    expect(read).not.toHaveProperty('later_key');
    expect(runRuntimeLimitsSchema.safeParse({ code_step_time_ms: 0 }).success).toBe(false);
  });

  it('REQ-765: publish names each extension type a plan leaves out once, and never a pack type', () => {
    expect(
      typesOutsidePlan(['code', 'notify', 'code', 'send_email'], EXTENSION, ['send_email']),
    ).toEqual(['code']);
    expect(typesOutsidePlan(['code', 'notify'], EXTENSION, [])).toEqual(['code']);
    expect(typesOutsidePlan(['code'], EXTENSION, null)).toEqual([]);
  });

  it('REQ-765: a plan caps agent turns from 1 to 20, and the stamp carries it', () => {
    expect(runRuntimeLimitsSchema.safeParse({ agent_turns: 3 }).success).toBe(true);
    expect(runRuntimeLimitsSchema.safeParse({ agent_turns: 0 }).success).toBe(false);
    expect(runRuntimeLimitsSchema.safeParse({ agent_turns: 21 }).success).toBe(false);
  });
});
