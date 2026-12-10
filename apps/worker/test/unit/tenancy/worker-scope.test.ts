import { describe, expect, it } from 'vitest';
import {
  acrossWorkspaces,
  ALL_WORKSPACES,
  inNamedWorkspace,
  inWorkspace,
  UnscopedWorkerError,
  workerScope,
} from '../../../src/tenancy/worker-scope.js';

describe('worker scope (REQ-714 part two)', () => {
  it('REQ-714: a worker transaction outside a lease or a sweep throws instead of acting in no workspace', () => {
    expect(() => workerScope()).toThrow(UnscopedWorkerError);
  });

  it('REQ-714: a lease acts in its workspace, timers it starts keep it, and a claim spans all', async () => {
    const seen = await inWorkspace('ws_b', async () => {
      const later = await new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve(workerScope());
        }, 1);
      });
      return [workerScope(), later];
    });
    expect(seen).toEqual(['ws_b', 'ws_b']);
    expect(acrossWorkspaces(() => workerScope())).toBe(ALL_WORKSPACES);
  });

  it("REQ-714: a lease can't take the cross-workspace value or an empty id", () => {
    expect(() => inWorkspace(ALL_WORKSPACES, () => 1)).toThrow(UnscopedWorkerError);
    expect(() => inWorkspace('', () => 1)).toThrow(UnscopedWorkerError);
  });

  it('REQ-714: a call outside a lease that names its workspace runs in it (eval run keys)', async () => {
    const open = inNamedWorkspace((ws) => Promise.resolve(`${ws}:${workerScope()}`));
    await expect(open('ws_b')).resolves.toBe('ws_b:ws_b');
  });
});
