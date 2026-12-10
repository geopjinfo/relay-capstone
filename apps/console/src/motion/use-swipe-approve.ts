import { useEffect, useRef, useState, type RefObject } from 'react';
import { animate } from './animate.js';
import { prefersReducedMotion } from './reduced.js';

/** Past this many pixels the drag means sideways, not a scroll or a tap. */
const SLOP = 8;
/** The release point: this share of the card's width, at most 120 px. */
const ARM_SHARE = 0.35;
const ARM_MAX = 120;
/** Past the release point the card follows at a third of the finger: the resistance. */
const RESIST = 0.35;

/** How far the card moves for a finger `dx` px to the right, with resistance past `arm`. */
export function swipeOffset(dx: number, arm: number): number {
  if (dx <= 0) return 0;
  return dx <= arm ? dx : arm + (dx - arm) * RESIST;
}

/** The drag distance that arms an approve for a surface this wide. */
export function armDistance(width: number): number {
  return Math.min(ARM_MAX, Math.max(48, width * ARM_SHARE));
}

/** A finger or stylus is the main pointer. */
function coarsePointer(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

interface Drag {
  id: number;
  x: number;
  y: number;
  sideways: boolean;
  armed: boolean;
  /** Where the card sits now, in px. */
  at: number;
  hold: Animation | null;
}

/**
 * Swipe right on `surface` to ask for an approve (D-2462). The card follows the finger through
 * the Web Animations API, so no style attribute is written (ADR-0005), and snaps back on
 * release. Releasing past the arm point calls `onApprove`, which opens the same confirm as the
 * Approve button: a swipe never decides alone. Touch screens only. Off with motion cut (REQ-348),
 * where the buttons are the only path, and off while `enabled` is false. Returns whether swiping is on and whether a
 * release would approve, for the hint and the label under the card.
 */
export function useSwipeApprove(
  surface: RefObject<HTMLElement | null>,
  options: { enabled: boolean; onApprove: () => void },
): { armed: boolean; active: boolean } {
  const { enabled } = options;
  const approve = useRef(options.onApprove);
  useEffect(() => {
    approve.current = options.onApprove;
  });
  const [armed, setArmed] = useState(false);
  // Read at render: the Motion setting re-renders the app when it changes (REQ-348). Touch
  // screens only: with a mouse the same drag selects text, and the buttons are right there.
  const active = enabled && !prefersReducedMotion() && coarsePointer();

  useEffect(() => {
    const el = surface.current;
    if (!active || el === null) return;
    let drag: Drag | null = null;

    const place = (d: Drag, x: number): void => {
      d.at = x;
      if (typeof el.animate !== 'function') return;
      d.hold?.cancel();
      d.hold = el.animate([{ transform: `translateX(${String(x)}px)` }], {
        duration: 0,
        fill: 'forwards',
      });
    };
    const end = (approveNow: boolean): void => {
      const d = drag;
      drag = null;
      setArmed(false);
      if (d === null) return;
      d.hold?.cancel();
      if (!approveNow && d.at > 0) {
        animate(
          el,
          { transform: [`translateX(${String(d.at)}px)`, 'translateX(0)'] },
          {
            speed: 'fast',
          },
        );
      }
      if (approveNow) approve.current();
    };

    const down = (e: PointerEvent): void => {
      if (!e.isPrimary || e.button !== 0 || e.pointerType === 'mouse' || drag !== null) return;
      drag = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        sideways: false,
        armed: false,
        at: 0,
        hold: null,
      };
    };
    const move = (e: PointerEvent): void => {
      const d = drag;
      if (d === null || e.pointerId !== d.id) return;
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (!d.sideways) {
        if (Math.abs(dy) > SLOP && Math.abs(dy) >= Math.abs(dx)) {
          // A scroll: let the page have it.
          drag = null;
          return;
        }
        if (dx <= SLOP) return;
        d.sideways = true;
        if ('setPointerCapture' in el) el.setPointerCapture(e.pointerId);
      }
      const arm = armDistance(el.getBoundingClientRect().width);
      place(d, swipeOffset(dx, arm));
      const nowArmed = dx >= arm;
      if (nowArmed !== d.armed) {
        d.armed = nowArmed;
        setArmed(nowArmed);
        // A short buzz where the device has one, as the preview's haptic-style snap.
        if (nowArmed && 'vibrate' in navigator) navigator.vibrate(10);
      }
    };
    const up = (e: PointerEvent): void => {
      if (drag === null || e.pointerId !== drag.id) return;
      end(drag.sideways && drag.armed);
    };
    const cancel = (e: PointerEvent): void => {
      if (drag === null || e.pointerId !== drag.id) return;
      end(false);
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', cancel);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
      drag?.hold?.cancel();
      drag = null;
    };
  }, [active, surface]);

  return { armed, active };
}
