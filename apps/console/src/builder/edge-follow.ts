/** A box in canvas pixels: where it sits and how big it is. */
export interface PixelRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** How close to the canvas edge a card moved by arrow key may get before the view follows it. */
export const EDGE_MARGIN = 48;

function axis(
  viewStart: number,
  viewSize: number,
  start: number,
  size: number,
  margin: number,
): number {
  const lead = viewStart + margin;
  const trail = viewStart + viewSize - margin;
  // Too big to keep both edges inside the margin: its leading edge wins.
  if (size > trail - lead) return start - lead;
  if (start < lead) return start - lead;
  if (start + size > trail) return start + size - trail;
  return 0;
}

/**
 * How far to pan the view (in pixels; positive is right or down) so a card inside the margin of
 * the viewport edge, or past it, sits at the margin again; 0 on an axis where it is clear (REQ-518).
 */
export function edgeFollowDelta(
  viewport: PixelRect,
  card: PixelRect,
  margin: number = EDGE_MARGIN,
): { readonly dx: number; readonly dy: number } {
  return {
    dx: axis(viewport.left, viewport.width, card.left, card.width, margin),
    dy: axis(viewport.top, viewport.height, card.top, card.height, margin),
  };
}
