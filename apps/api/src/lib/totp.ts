import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// RFC 6238 TOTP on node:crypto (D-288): HMAC-SHA-1, 30-second steps, 6 digits, which every
// authenticator app supports by default. No library: the algorithm is RFC 4226's dynamic
// truncation over a counter, and the RFC's own vectors test it.

export const TOTP_STEP_SECONDS = 30;
const DIGITS = 6;
/** One step either side, for clock drift between the phone and the server. */
const WINDOW = 1;
export const TOTP_SECRET_BYTES = 20;
const ISSUER = 'Relay';

/** The code for counter `step` (RFC 4226 section 5.3). */
export function totpAt(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = (mac.at(-1) ?? 0) & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0');
}

/**
 * The step `code` belongs to, within one step of `nowMs`, or null. Every candidate is compared
 * in constant time, and all three are always computed, so timing says nothing about which
 * step matched. The caller must still refuse a step it has already accepted (replay).
 */
export function verifyTotp(secret: Buffer, code: string, nowMs: number): number | null {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const given = Buffer.from(code, 'ascii');
  const current = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
  let matched: number | null = null;
  for (let step = current - WINDOW; step <= current + WINDOW; step += 1) {
    if (timingSafeEqual(Buffer.from(totpAt(secret, step), 'ascii'), given) && matched === null) {
      matched = step;
    }
  }
  return matched;
}

export function generateTotpSecret(): Buffer {
  return randomBytes(TOTP_SECRET_BYTES);
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 without padding, the form authenticator apps take. */
export function base32Encode(data: Buffer): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET.charAt((value << (5 - bits)) & 31);
  return out;
}

/** The enrolment link an authenticator app reads (as a QR code or pasted). */
export function otpauthUri(secret: Buffer, account: string): string {
  const label = encodeURIComponent(`${ISSUER}:${account}`);
  const params = new URLSearchParams({
    secret: base32Encode(secret),
    issuer: ISSUER,
    algorithm: 'SHA1',
    digits: String(DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
