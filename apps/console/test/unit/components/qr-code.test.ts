import { describe, expect, it } from 'vitest';
import { encode } from 'uqr';
import { qrPath } from '../../../src/components/qr-code.js';

const URI =
  'otpauth://totp/Relay:ops%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Relay';

describe('two-step QR code (REQ-725)', () => {
  it('REQ-725: encodes the otpauth link with a quiet zone and the three finder patterns', () => {
    const qr = encode(URI, { ecc: 'M', border: 4 });
    const inner = qr.size - 8;
    // Version n is 17 + 4n modules wide.
    expect((inner - 17) % 4).toBe(0);
    expect(qr.data[0]?.some(Boolean)).toBe(false);
    expect(qr.data[3]?.some(Boolean)).toBe(false);
    const at = (x: number, y: number): boolean => qr.data[y + 4]?.[x + 4] ?? false;
    for (const [ox, oy] of [
      [0, 0],
      [inner - 7, 0],
      [0, inner - 7],
    ] as const) {
      // A finder is a dark 7x7 ring, a light ring, and a dark 3x3 centre.
      expect(at(ox, oy)).toBe(true);
      expect(at(ox + 6, oy + 6)).toBe(true);
      expect(at(ox + 1, oy + 1)).toBe(false);
      expect(at(ox + 3, oy + 3)).toBe(true);
    }
  });

  it('REQ-725: draws one path square per dark module', () => {
    const data = [
      [true, false],
      [false, true],
    ];
    expect(qrPath(data)).toBe('M0 0h1v1h-1zM1 1h1v1h-1z');
  });
});
