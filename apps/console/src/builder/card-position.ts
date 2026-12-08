/** Where a card sits on the canvas, in flow coordinates. Kept out of canvas.tsx so the pure draft and layout modules don't import a component file. */
export interface CardPosition {
  readonly x: number;
  readonly y: number;
}
