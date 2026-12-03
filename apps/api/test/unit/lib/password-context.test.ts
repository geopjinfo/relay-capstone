import { describe, expect, it } from 'vitest';
import { passwordContextWord } from '../../../src/lib/password.js';

describe('password context words', () => {
  it('REQ-276: a password may not contain the product name, "workflow", or a part of its own email', () => {
    const email = 'dana.ops@acme-corp.example.com';
    for (const [password, word] of [
      ['my Relay password 2026', 'relay'],
      ['WORKFLOWS all the way', 'workflow'],
      ['xx dana.ops xx long', 'dana.ops'],
      ['acme-corp forever and ever', 'acme-corp'],
      ['an example of a passphrase', 'example'],
    ] as const) {
      expect(passwordContextWord(password, email), password).toBe(word);
    }
    // The top-level domain and parts shorter than four characters don't count.
    expect(passwordContextWord('correct horse battery staple com', email)).toBeNull();
    expect(passwordContextWord('correct horse ann battery', 'ann@x.io')).toBeNull();
  });
});
