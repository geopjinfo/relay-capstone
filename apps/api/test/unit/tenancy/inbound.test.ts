import { describe, expect, it } from 'vitest';
import { inDefaultWorkspace, inWorkspaceOf } from '../../../src/tenancy/inbound.js';
import { currentWorkspaceId, setTenancyMode } from '../../../src/tenancy/request-tenant.js';

describe('inbound tenant (REQ-713 part two)', () => {
  it('REQ-713: an inbound call runs in the workspace its arguments name, or the default when none matches', async () => {
    setTenancyMode('multi');
    try {
      const seen: string[] = [];
      const press = inWorkspaceOf(
        ([runId]) => Promise.resolve(runId === 'run_b' ? 'ws_b' : null),
        (runId: string, note: string) => {
          seen.push(`${runId}:${note}:${currentWorkspaceId()}`);
          return Promise.resolve(seen.length);
        },
      );
      await expect(press('run_b', 'x')).resolves.toBe(1);
      await press('run_unknown', 'y');
      await inDefaultWorkspace((n: string) => {
        seen.push(`${n}:${currentWorkspaceId()}`);
        return Promise.resolve();
      })('install');
      expect(seen).toEqual(['run_b:x:ws_b', 'run_unknown:y:ws_default', 'install:ws_default']);
    } finally {
      setTenancyMode('single');
    }
  });

  it('REQ-713: an inbound call that names no workspace answers onMissing without running', async () => {
    let ran = false;
    const accept = inWorkspaceOf(
      ([token]) => Promise.resolve(token === 'good' ? 'ws_b' : null),
      (token: string) => {
        expect(token).toBe('good');
        ran = true;
        return Promise.resolve('accepted');
      },
      () => Promise.resolve('refused'),
    );
    await expect(accept('ambiguous')).resolves.toBe('refused');
    expect(ran).toBe(false);
    await expect(accept('good')).resolves.toBe('accepted');
  });
});
