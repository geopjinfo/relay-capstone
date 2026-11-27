import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/**
 * Constant-time equality for the Bearer token and webhook secrets (SAD 11). Hashing first gives
 * both sides the same length, so nothing leaks through length and there's no length check to get
 * wrong.
 */
export function secretEquals(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}
