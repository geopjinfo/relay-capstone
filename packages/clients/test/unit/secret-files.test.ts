import { describe, expect, it } from 'vitest';
import { resolveSecretFiles } from '../../src/secrets/secret-files.js';

const files: Record<string, string> = {
  '/run/secrets/token': 'from-a-file\n',
  '/run/secrets/empty': '\n',
};
const read = (p: string): string => {
  const v = files[p];
  if (v === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  return v;
};

describe('secret files', () => {
  it('REQ-276: <NAME>_FILE fills <NAME> from a file, refused alongside <NAME>, and never echoed', () => {
    const ok = resolveSecretFiles({ X_FILE: '/run/secrets/token', Y: 'kept' }, ['X', 'Y'], read);
    expect(ok.issues).toEqual([]);
    expect(ok.env).toMatchObject({ X: 'from-a-file', Y: 'kept' });

    const both = resolveSecretFiles({ X: 'env', X_FILE: '/run/secrets/token' }, ['X'], read);
    expect(both.issues).toEqual([{ path: 'X', message: 'set it or X_FILE, not both' }]);

    const missing = resolveSecretFiles({ X_FILE: '/run/secrets/nope' }, ['X'], read);
    expect(missing.issues).toEqual([{ path: 'X_FILE', message: "can't be read (ENOENT)" }]);

    const empty = resolveSecretFiles({ X_FILE: '/run/secrets/empty' }, ['X'], read);
    expect(empty.issues).toEqual([{ path: 'X_FILE', message: 'names an empty file' }]);
    expect(JSON.stringify([both, missing, empty].map((r) => r.issues))).not.toContain(
      'from-a-file',
    );

    // Names not listed are left alone, and an empty _FILE counts as unset.
    expect(
      resolveSecretFiles({ Z_FILE: '/run/secrets/token', X_FILE: '' }, ['X'], read).env,
    ).toEqual({
      Z_FILE: '/run/secrets/token',
      X_FILE: '',
    });
  });
});
