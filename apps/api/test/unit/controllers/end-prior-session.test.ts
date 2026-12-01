import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { endPriorSession } from '../../../src/controllers/auth-controller.js';
import type { LoginService } from '../../../src/services/login-service.js';

function capture() {
  const lines: string[] = [];
  const log = pino({ level: 'info' }, { write: (l: string) => lines.push(l) });
  return { lines, log };
}

type Logout = LoginService['logout'];

describe('endPriorSession', () => {
  it('REQ-276: ends the held session as replaced, and never fails the sign-in when that fails', async () => {
    const seen: unknown[] = [];
    const ok: Logout = (token, _trail, reason) => {
      seen.push([token, reason]);
      return Promise.resolve({ ok: true, value: { sessionId: 'ses_1', userId: 'usr_1' } });
    };
    const a = capture();
    await endPriorSession({ logout: ok }, 'tok', a.log);
    expect(seen).toEqual([['tok', 'replaced_on_sign_in']]);
    expect(a.lines.join('')).toContain('previous session ended on sign-in');
    expect(a.lines.join('')).not.toContain('tok');

    // No cookie: nothing is called.
    await endPriorSession({ logout: ok }, null, a.log);
    await endPriorSession({ logout: ok }, undefined, a.log);
    expect(seen).toHaveLength(1);

    // A refused or throwing logout is a warning, not an error the sign-in sees.
    const refused: Logout = () =>
      Promise.resolve({ ok: false, error: { code: 'internal_error', message: 'x' } });
    const thrown: Logout = () => Promise.reject(new Error('database gone'));
    for (const logout of [refused, thrown]) {
      const c = capture();
      await expect(endPriorSession({ logout }, 'tok', c.log)).resolves.toBeUndefined();
      expect(c.lines.join('')).toContain('could not end the previous session on sign-in');
    }
  });
});
