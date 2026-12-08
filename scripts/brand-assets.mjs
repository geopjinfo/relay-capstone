// pnpm brand [--check] (REQ-305): writes the Trace logo, the wordmark logo and the favicons
// from one drawing, so the files in docs/assets and both apps' src/brand never drift. --check
// exits 1 when a committed file differs. The .ico is rasterised here with node:zlib, no
// image library (the same call as the site's Open Graph card, D-583).
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

/**
 * The Trace on a 48-unit grid: three run steps on a stepped line, the last one hollow because
 * the run is still on it. Every stroke is 3 units with square joins, so it stays crisp at 16 px.
 */
export const MARK = {
  frame: { x: 4, y: 4, size: 40, radius: 2 },
  line: 'M12 32H24V24H36V21',
  steps: [
    { x: 8.5, y: 28.5 },
    { x: 20.5, y: 20.5 },
  ],
  current: { x: 32.5, y: 12.5 },
  node: 7,
  stroke: 3,
};

/** The favicon's fixed colours: ink tile, paper line, the dark theme's ultraviolet accent. */
export const FAVICON_COLOURS = { tile: '#16171a', line: '#f9fafc', current: '#b9a1fe' };
export const ICO_SIZES = [16, 32, 48];

const nodes = (fill) =>
  MARK.steps
    .map(
      (s) =>
        `<rect x="${s.x}" y="${s.y}" width="${MARK.node}" height="${MARK.node}" fill="${fill}"/>`,
    )
    .join('');

const current = (stroke) =>
  `<rect x="${MARK.current.x}" y="${MARK.current.y}" width="${MARK.node}" height="${MARK.node}" fill="none" stroke="${stroke}" stroke-width="${MARK.stroke}"/>`;

const line = (stroke) =>
  `<path d="${MARK.line}" fill="none" stroke="${stroke}" stroke-width="${MARK.stroke}"/>`;

const frame = () => {
  const f = MARK.frame;
  return `<rect x="${f.x}" y="${f.y}" width="${f.size}" height="${f.size}" rx="${f.radius}" fill="none" stroke="currentColor" stroke-width="${MARK.stroke}"/>`;
};

/** The mark alone, in `currentColor`, so it takes the colour of the text around it. */
export function markSvg() {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48" role="img" aria-label="Relay">' +
    `<title>Relay</title>${frame()}${line('currentColor')}${nodes('currentColor')}${current('currentColor')}</svg>\n`
  );
}

/**
 * The mark and the wordmark. The word is set in IBM Plex Mono 500, as the console and the site
 * set it; where the face isn't installed it falls back to the system monospace.
 */
export function logoSvg() {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="168" height="48" viewBox="0 0 168 48" role="img" aria-label="Relay">' +
    `<title>Relay</title>${frame()}${line('currentColor')}${nodes('currentColor')}${current('currentColor')}` +
    '<text x="58" y="34" fill="currentColor" font-family="\'IBM Plex Mono\', ui-monospace, monospace" font-size="30" font-weight="500">relay</text></svg>\n'
  );
}

/**
 * A browser tab draws the favicon on its own colour, which `currentColor` can't follow and a
 * `<style>` media query would need, so the favicon brings its own ink tile in place of the frame.
 */
export function faviconSvg() {
  const c = FAVICON_COLOURS;
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">' +
    `<rect width="48" height="48" rx="10" fill="${c.tile}"/>${line(c.line)}${nodes(c.line)}${current(c.current)}</svg>\n`
  );
}

const hex = (colour) => [1, 3, 5].map((i) => Number.parseInt(colour.slice(i, i + 2), 16));

// The favicon as filled boxes in paint order. Square joins mean each line segment runs half a
// stroke past each corner it turns, and butt caps mean it stops at its ends.
function shapes() {
  const half = MARK.stroke / 2;
  const n = MARK.node;
  const c = MARK.current;
  const box = (x0, y0, x1, y1) => ({ x0, y0, x1, y1 });
  return [
    {
      colour: FAVICON_COLOURS.line,
      boxes: [
        box(12, 32 - half, 24 + half, 32 + half),
        box(24 - half, 24 - half, 24 + half, 32 + half),
        box(24 - half, 24 - half, 36 + half, 24 + half),
        box(36 - half, 21, 36 + half, 24 + half),
        ...MARK.steps.map((s) => box(s.x, s.y, s.x + n, s.y + n)),
      ],
    },
    {
      colour: FAVICON_COLOURS.current,
      boxes: [
        box(c.x - half, c.y - half, c.x + n + half, c.y + half),
        box(c.x - half, c.y + n - half, c.x + n + half, c.y + n + half),
        box(c.x - half, c.y - half, c.x + half, c.y + n + half),
        box(c.x + n - half, c.y - half, c.x + n + half, c.y + n + half),
      ],
    },
  ];
}

const inTile = (x, y) => {
  const r = 10;
  const cx = Math.min(Math.max(x, r), 48 - r);
  const cy = Math.min(Math.max(y, r), 48 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};

/** The favicon at `size` px as RGBA, each pixel the average of an 8 x 8 grid of samples. */
export function rasterise(size) {
  const grid = 8;
  const layers = shapes();
  const tile = hex(FAVICON_COLOURS.tile);
  const out = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < grid; sy += 1) {
        for (let sx = 0; sx < grid; sx += 1) {
          const x = ((px + (sx + 0.5) / grid) * 48) / size;
          const y = ((py + (sy + 0.5) / grid) * 48) / size;
          if (!inTile(x, y)) continue;
          let colour = tile;
          for (const layer of layers) {
            if (layer.boxes.some((q) => x >= q.x0 && x < q.x1 && y >= q.y0 && y < q.y1)) {
              colour = hex(layer.colour);
            }
          }
          r += colour[0];
          g += colour[1];
          b += colour[2];
          a += 1;
        }
      }
      const i = (py * size + px) * 4;
      // Colour is averaged over covered samples only, so the tile's edge doesn't darken.
      out[i] = a === 0 ? 0 : Math.round(r / a);
      out[i + 1] = a === 0 ? 0 : Math.round(g / a);
      out[i + 2] = a === 0 ? 0 : Math.round(b / a);
      out[i + 3] = Math.round((a * 255) / (grid * grid));
    }
  }
  return out;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** PNG bytes: 8-bit RGBA, no interlace, filter 0 on every row. */
export function png(size) {
  const pixels = rasterise(size);
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let row = 0; row < size; row += 1) {
    raw.set(pixels.subarray(row * stride, (row + 1) * stride), row * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** An .ico holding a PNG per size, which every browser since 2010 reads. */
export function faviconIco() {
  const images = ICO_SIZES.map((size) => png(size));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map((image, i) => {
    const size = ICO_SIZES[i] ?? 0;
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size, 0);
    entry.writeUInt8(size, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(image.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += image.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...images]);
}

/** Every file this script owns, by path from the repository root. */
export function brandFiles() {
  const ico = faviconIco();
  const favicon = faviconSvg();
  return new Map([
    ['docs/assets/trace-mark.svg', Buffer.from(markSvg())],
    ['docs/assets/trace-logo.svg', Buffer.from(logoSvg())],
    ['apps/console/src/brand/favicon.svg', Buffer.from(favicon)],
    ['apps/console/src/brand/favicon.ico', ico],
    ['apps/site/src/brand/favicon.svg', Buffer.from(favicon)],
    ['apps/site/src/brand/favicon.ico', ico],
  ]);
}

/** A brand file's bytes, or none when it is missing: a missing file is stale like a changed one. */
export function readCurrent(file) {
  try {
    return readFileSync(file);
  } catch (err) {
    // Any other failure (permissions, a directory in the way) is a broken checkout, not staleness.
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return Buffer.alloc(0);
    throw err;
  }
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const check = process.argv.includes('--check');
  const stale = [];
  for (const [path, bytes] of brandFiles()) {
    const file = join(root, path);
    if (check) {
      if (!readCurrent(file).equals(bytes)) stale.push(path);
    } else {
      writeFileSync(file, bytes);
    }
  }
  if (stale.length > 0) {
    console.error(`Brand files differ from the drawing; run pnpm brand:\n  ${stale.join('\n  ')}`);
    process.exit(1);
  }
  console.log(check ? 'Brand files are current.' : 'Wrote the brand files.');
}

// Compared as file URLs of the real path, so a space or a symlink in the path still runs main.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) main();
