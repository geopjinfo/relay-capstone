import { describe, expect, it } from 'vitest';
import { passwordStrength } from '../../../src/routes/access/password-strength.js';
import { signupErrors } from '../../../src/routes/access/signup-page.js';

describe('sign-up checks (REQ-720)', () => {
  it('REQ-720: grades passwords by length first, mixing classes a little', () => {
    expect(passwordStrength('').label).toBe('Too short');
    expect(passwordStrength('elevenchars').label).toBe('Too short');
    expect(passwordStrength('a'.repeat(40)).label).toBe('Weak');
    expect(passwordStrength('twelve chars').label).toBe('Weak');
    expect(passwordStrength('sixteen chars ok').label).toBe('Fair');
    expect(passwordStrength('twenty characters ok').label).toBe('Good');
    expect(passwordStrength('Twenty characters, 1').label).toBe('Strong');
  });

  it('REQ-720: names every field that would be refused, not only the first', () => {
    expect(signupErrors({ name: ' ', email: 'ada@', password: 'short' }, false)).toEqual({
      name: 'Enter your name.',
      email: 'Enter a valid email address, like name@company.com.',
      password: 'Use a password of at least 12 characters.',
      terms: 'Accept the terms to create an account.',
    });
    expect(
      signupErrors({ name: 'Ada', email: 'ada@example.com', password: 'a long phrase' }, true),
    ).toEqual({});
  });
});
