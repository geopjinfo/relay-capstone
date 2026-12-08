import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  brandFiles,
  FAVICON_COLOURS,
  faviconIco,
  ICO_SIZES,
  logoSvg,
  MARK,
  markSvg,
  rasterise,
  readCurrent,
} from '../../../scripts/brand-assets.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (path: string): Buffer => readFileSync(`${root}/${path}`);
const text = (path: string): string => read(path).toString('utf8');

describe('the Trace logo and favicons (REQ-305)', () => {
  it('REQ-305: every committed brand file is what the drawing produces', () => {
    for (const [path, bytes] of brandFiles()) {
      expect(read(path).equals(bytes), `${path} is stale: run pnpm brand`).toBe(true);
    }
  });

  it('REQ-305: the check reads a missing brand file as empty and fails on any other read error', () => {
    expect(readCurrent(`${root}/apps/console/src/brand/no-such-file.svg`).length).toBe(0);
    // A directory where a file should be is a broken checkout, not a stale file.
    expect(() => readCurrent(`${root}/apps/console/src/brand`)).toThrow(/EISDIR/);
  });

  it('REQ-305: the logo files are SVG with no style block, drawn in currentColor', () => {
    for (const svg of [markSvg(), logoSvg()]) {
      expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      expect(svg).not.toMatch(/<style|style=/);
      expect(svg).toContain('<title>Relay</title>');
      // One colour, the text's own: no fixed fill or stroke anywhere.
      const colours = [...svg.matchAll(/(?:fill|stroke)="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(colours)).toEqual(new Set(['none', 'currentColor']));
    }
  });

  it('REQ-305: the wordmark is set in IBM Plex Mono 500', () => {
    const word = /<text[^>]*>relay<\/text>/.exec(logoSvg())?.[0] ?? '';
    expect(word).toContain('font-family="\'IBM Plex Mono\', ui-monospace, monospace"');
    expect(word).toContain('font-weight="500"');
  });

  it('REQ-305: the favicon has its own tile, so it reads on a light or dark tab', () => {
    const svg = text('apps/console/src/brand/favicon.svg');
    expect(svg).not.toMatch(/<style|currentColor/);
    expect(svg).toContain(`fill="${FAVICON_COLOURS.tile}"`);
  });

  it('REQ-305: the .ico holds a 16, 32 and 48 px PNG with the tile and the current step', () => {
    const ico = faviconIco();
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(ICO_SIZES.length);
    ICO_SIZES.forEach((size, i) => {
      const entry = 6 + 16 * i;
      expect(ico.readUInt8(entry)).toBe(size);
      const offset = ico.readUInt32LE(entry + 12);
      expect(ico.subarray(offset, offset + 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
    });
    const pixels = rasterise(48);
    const at = (x: number, y: number): number[] => [
      ...pixels.subarray((y * 48 + x) * 4, (y * 48 + x) * 4 + 4),
    ];
    expect(at(0, 0)[3]).toBe(0);
    expect(at(24, 44)).toEqual([0x16, 0x17, 0x1a, 255]);
    // The middle of the current step's left edge is the accent; its inside is the tile.
    expect(at(32, 16)).toEqual([0xb9, 0xa1, 0xfe, 255]);
    expect(at(36, 16)).toEqual([0x16, 0x17, 0x1a, 255]);
  });

  it('REQ-305: the console, the site and both pages link the same drawing', () => {
    const component = text('apps/console/src/components/trace-mark.tsx');
    const site = text('apps/site/index.html');
    expect(component).toContain(`d="${MARK.line}"`);
    expect(site.split(`d="${MARK.line}"`)).toHaveLength(3);
    for (const html of [site, text('apps/console/index.html')]) {
      expect(html).toContain('<link rel="icon" href="./src/brand/favicon.ico"');
      expect(html).toContain(
        '<link rel="icon" href="./src/brand/favicon.svg" type="image/svg+xml"',
      );
    }
  });
});
