import { describe, expect, it } from 'vitest';
import { EDGE_MARGIN, edgeFollowDelta } from '../../../src/builder/edge-follow.js';

const view = { left: 0, top: 0, width: 800, height: 400 };
const card = (left: number, top: number, width = 220, height = 64) => ({
  left,
  top,
  width,
  height,
});

describe('edge-follow pan (REQ-518)', () => {
  it('REQ-518: a card clear of the margin needs no pan', () => {
    expect(edgeFollowDelta(view, card(100, 100))).toEqual({ dx: 0, dy: 0 });
    // Exactly on the margin is still clear.
    expect(edgeFollowDelta(view, card(800 - EDGE_MARGIN - 220, EDGE_MARGIN))).toEqual({
      dx: 0,
      dy: 0,
    });
  });

  it('REQ-518: a card past the right edge pans by the overshoot plus the margin', () => {
    expect(edgeFollowDelta(view, card(610, 100)).dx).toBe(30 + EDGE_MARGIN);
  });

  it('REQ-518: a card inside the margin pans just enough, and the other edges mirror it', () => {
    expect(edgeFollowDelta(view, card(540, 100)).dx).toBe(8);
    expect(edgeFollowDelta(view, card(20, 100)).dx).toBe(-28);
    expect(edgeFollowDelta(view, card(100, 10)).dy).toBe(-38);
    expect(edgeFollowDelta(view, card(100, 350)).dy).toBe(14 + EDGE_MARGIN);
  });

  it('REQ-518: a card larger than the viewport aligns its leading edge to the margin', () => {
    expect(edgeFollowDelta(view, card(100, 100, 900)).dx).toBe(100 - EDGE_MARGIN);
    expect(edgeFollowDelta(view, card(-20, 100, 900)).dx).toBe(-20 - EDGE_MARGIN);
  });
});
