import { useMemo, type JSX } from 'react';
import { encode } from 'uqr';

/** One SVG path for the dark modules, so a version 10 code is a single element, not hundreds. */
export function qrPath(data: readonly (readonly boolean[])[]): string {
  const parts: string[] = [];
  data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) parts.push(`M${String(x)} ${String(y)}h1v1h-1z`);
    });
  });
  return parts.join('');
}

/**
 * A QR code drawn locally as SVG (D-2124): the text never leaves the browser, and nothing is
 * fetched or injected as markup, so the console's CSP holds. Black on white in both themes,
 * since scanners need the contrast, with the standard four-module quiet zone.
 */
export function QrCode(props: { value: string; label: string; size?: number }): JSX.Element {
  const qr = useMemo(() => encode(props.value, { ecc: 'M', border: 4 }), [props.value]);
  const size = props.size ?? 192;
  return (
    <svg
      role="img"
      aria-label={props.label}
      width={size}
      height={size}
      viewBox={`0 0 ${String(qr.size)} ${String(qr.size)}`}
      shapeRendering="crispEdges"
      className="rounded-control"
    >
      <rect width={qr.size} height={qr.size} className="fill-white" />
      <path d={qrPath(qr.data)} className="fill-black" />
    </svg>
  );
}
