import type { TemplateManifest } from '@relay/contract';

function escapeXml(value: string): string {
  return value
    .replaceAll(/[^\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

// Drawn from the definition alone, so a checked-in template (at build time) and a workspace one
// (on request, REQ-345) get the same picture.
export function renderThumbnail({ definition }: TemplateManifest): string {
  const { name, entry, nodes } = definition;
  const rowY = (index: number) => 68 + 38 * index;
  const rows = new Map(nodes.map(({ id }, index) => [id, rowY(index)]));
  const spans = nodes
    .flatMap((node, index) =>
      [node.next, node.on_true, node.on_false].flatMap((target) => {
        const start = rowY(index);
        const end = target == null ? undefined : rows.get(target);
        if (end === undefined) return [];
        return start === end ? [{ start: start - 6, end: end + 6 }] : [{ start, end }];
      }),
    )
    .sort((a, b) => Math.min(a.start, a.end) - Math.min(b.start, b.end));
  const laneEnds: number[] = [];
  const edges = spans.map(({ start, end }) => {
    const top = Math.min(start, end);
    const freeLane = laneEnds.findIndex((bottom) => bottom < top);
    const lane = freeLane === -1 ? laneEnds.length : freeLane;
    laneEnds[lane] = Math.max(start, end);
    const x = 280 + 10 * lane;
    return `<path d="M256 ${String(start)} H${String(x)} V${String(end)} H256"/>`;
  });
  const cards = nodes.map(({ id, type }, index) => {
    const y = rowY(index);
    const fill = id === entry ? '#c9ddfd' : '#e4ecf7';
    return `<rect x="24" y="${String(y - 14)}" width="230" height="28" rx="7" fill="${fill}"/><text x="34" y="${String(y + 4)}" font-size="12">${escapeXml(id.slice(0, 21))}</text><text x="244" y="${String(y + 4)}" font-size="10" text-anchor="end" fill="#43536a">${escapeXml(type.slice(0, 15))}</text>`;
  });
  const height = 78 + 38 * nodes.length;
  const width = 336 + 10 * Math.max(0, laneEnds.length - 4);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(width)} ${String(height)}" role="img">`,
    `<title>${escapeXml(name)}</title>`,
    '<rect width="100%" height="100%" rx="14" fill="#f4f8fe"/>',
    '<defs><marker id="arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 Z" fill="#587495"/></marker></defs>',
    `<g fill="none" stroke="#587495" marker-end="url(#arrow)">${edges.join('')}</g>`,
    '<g font-family="system-ui, sans-serif" fill="#14243b">',
    `<text x="24" y="34" font-size="16" font-weight="600">${escapeXml(name.slice(0, 32))}</text>`,
    ...cards,
    '</g>',
    '</svg>',
    '',
  ].join('\n');
}
