import { useEffect, useRef, useState, type JSX, type RefObject } from 'react';
import { MiniMap, Panel, useReactFlow, useStore } from '@xyflow/react';
import { Button } from '../components/button.js';
import { ICON, Maximize, Minus, Plus } from '../components/icons.js';
import {
  FIT_PADDING,
  VIEW_KEYS,
  viewActionFor,
  viewDuration,
  type ViewAction,
} from './canvas-view.js';

// The zoom group's quiet square buttons, as the app preview draws them (D-2355).
const ZOOM = 'size-7 px-0! py-0!';

/**
 * Zoom in, out and fit, and Tidy when the canvas can be edited, as named buttons in a toolbar.
 * React Flow's own Controls panel carries an aria-label on a div with no role, which axe
 * rejects. The same moves have keys anywhere in the canvas (REQ-515), passed in through `keysRef`,
 * and each one says the new zoom in a polite live region once it lands.
 */
/** Takes a key press from the canvas and says whether it was a zoom key it acted on. */
export type ViewKeyHandler = (event: KeyboardEvent) => boolean;

export function CanvasToolbar(props: {
  onTidy?: () => void;
  keysRef: RefObject<ViewKeyHandler | null>;
}): JSX.Element {
  const flow = useReactFlow();
  const { onTidy, keysRef } = props;
  const [said, setSaid] = useState('');
  const zoom = useStore((s) => s.transform[2]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const act = (action: ViewAction, repeat = false): void => {
    // A held key starts a new zoom every repeat; animating each would cut the last one short.
    const duration = repeat ? 0 : viewDuration();
    if (action === 'in') void flow.zoomIn({ duration });
    else if (action === 'out') void flow.zoomOut({ duration });
    else if (action === 'actual') void flow.zoomTo(1, { duration });
    else void flow.fitView({ duration, padding: FIT_PADDING });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const text = `Zoom ${String(Math.round(flow.getZoom() * 100))}%`;
      // A trailing no-break space makes the same words a change, so they're read again.
      setSaid((before) => (before === text ? `${text}\u00a0` : text));
    }, duration + 20);
  };
  const actRef = useRef(act);
  useEffect(() => {
    actRef.current = act;
  });
  useEffect(() => {
    keysRef.current = (event) => {
      const action = viewActionFor(event);
      if (action === null) return false;
      actRef.current(action, event.repeat);
      return true;
    };
    return () => {
      keysRef.current = null;
      clearTimeout(timer.current);
    };
  }, [keysRef]);

  return (
    <Panel
      position="top-right"
      role="toolbar"
      aria-label="Canvas"
      className="flex max-w-[calc(100%-2rem)] flex-wrap items-center justify-end gap-1.5"
    >
      {onTidy !== undefined && (
        <Button
          variant="secondary"
          className="min-h-8 px-2.5! py-0! text-xs shadow-card"
          onClick={() => {
            onTidy();
            // After the tidy positions render, so the fit sees them.
            requestAnimationFrame(
              () => void flow.fitView({ duration: viewDuration(), padding: FIT_PADDING }),
            );
          }}
        >
          Tidy
        </Button>
      )}
      <div className="flex items-center gap-0.5 rounded-control border bg-surface p-0.5 shadow-card">
        <Button
          variant="ghost"
          className={ZOOM}
          aria-label="Zoom out"
          title="Zoom out"
          aria-keyshortcuts={VIEW_KEYS.out}
          onClick={() => {
            act('out');
          }}
        >
          <Minus {...ICON} />
        </Button>
        {/* The live region below says the zoom after each move; this is the glance. */}
        <span aria-hidden="true" className="w-10 text-center font-mono text-xs text-fg-muted">
          {`${String(Math.round(zoom * 100))}%`}
        </span>
        <Button
          variant="ghost"
          className={ZOOM}
          aria-label="Zoom in"
          title="Zoom in"
          aria-keyshortcuts={VIEW_KEYS.in}
          onClick={() => {
            act('in');
          }}
        >
          <Plus {...ICON} />
        </Button>
        <Button
          variant="ghost"
          className={ZOOM}
          aria-label="Fit"
          title="Fit to view"
          aria-keyshortcuts={VIEW_KEYS.fit}
          onClick={() => {
            act('fit');
          }}
        >
          <Maximize {...ICON} />
        </Button>
      </div>
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {said}
      </span>
    </Panel>
  );
}

/**
 * The builder's map of the whole workflow. Drag inside it to pan, or click a spot to centre
 * the canvas there at the same zoom (REQ-515). It hides on a narrow canvas (canvas.css) so it
 * never sits over the toolbar or the attribution link.
 */
export function CanvasMap(): JSX.Element {
  const flow = useReactFlow();
  return (
    <MiniMap
      position="bottom-right"
      pannable
      ariaLabel="Map of the whole workflow"
      onClick={(_event, at) => {
        void flow.setCenter(at.x, at.y, { zoom: flow.getZoom(), duration: viewDuration() });
      }}
    />
  );
}
