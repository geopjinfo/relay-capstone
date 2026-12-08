import { describe, expect, it } from 'vitest';
import { needsReindex, type DatabaseCollation } from '@relay/db';

const musl: DatabaseCollation = {
  name: 'relay',
  provider: 'c',
  collate: 'en_US.utf8',
  recorded: null,
  actual: '2.36',
};

describe('libc change check', () => {
  it('REQ-475: a database made under musl and opened under glibc needs its indexes rebuilt', () => {
    expect(needsReindex(musl)).toBe(true);
  });

  it('REQ-475: a recorded version, a server reporting none, a C locale or ICU never triggers a rebuild', () => {
    expect(needsReindex({ ...musl, recorded: '2.36' })).toBe(false);
    // Postgres itself warns when a recorded version differs; that is not this check's case.
    expect(needsReindex({ ...musl, recorded: '2.31' })).toBe(false);
    expect(needsReindex({ ...musl, actual: null })).toBe(false);
    for (const collate of ['C', 'POSIX', 'C.UTF-8', 'c.utf8'])
      expect(needsReindex({ ...musl, collate })).toBe(false);
    expect(needsReindex({ ...musl, provider: 'i' })).toBe(false);
  });
});
