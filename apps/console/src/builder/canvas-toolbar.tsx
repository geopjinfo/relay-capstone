import { useEffect, useRef, useState, type JSX } from 'react';
import { MiniMap, Panel, useReactFlow } from '@xyflow/react';
import { Button } from '../components/button.js';
import { VIEW_KEYS, viewActionFor, viewDuration, type ViewAction } from './canvas-view.js';

const SMALL = 'px-2! py-0.5! text-xs';

/**
 * Zoom in, out and fit, and Tidy when the canvas can be edited, as named buttons in a toolbar.
 * React Flow's own Controls panel carries an aria-label on a div with no role, which axe
 * rejects. The same moves have keys anywhere in the canvas (REQ-515), and each one says the
 * new zoom in a polite live region once it lands.
 */
export function CanvasToolbar(props: { onTidy?: () => void }): JSX.Element {
  const flow = useReactFlow();
  const { onTidy } = props;
  const [said, setSaid] = useState('');
  const live = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const act = (action: ViewAction): void => {
    const duration = viewDuration();
    if (action === 'in') void flow.zoomIn({ duration });
    else if (action === 'out') void flow.zoomOut({ duration });
    else if (action === 'actual') void flow.zoomTo(1, { duration });
    else void flow.fitView({ duration });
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
    // The whole canvas, so a key works with focus on a card or on a button here.
    const root = live.current?.closest('.react-flow');
    if (root === null || root === undefined || !(root instanceof HTMLElement)) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      const action = viewActionFor(event);
      if (action === null) return;
      event.preventDefault();
      actRef.current(action);
    };
    root.addEventListener('keydown', onKey);
    return () => {
      root.removeEventListener('keydown', onKey);
      clearTimeout(timer.current);
    };
  }, []);

  return (
    <Panel
      position="top-right"
      role="toolbar"
      aria-label="Canvas"
      className="flex max-w-[calc(100%-2rem)] flex-wrap justify-end gap-1"
    >
      {onTidy !== undefined && (
        <Button
          variant="secondary"
          className={SMALL}
          onClick={() => {
            onTidy();
            // After the tidy positions render, so the fit sees them.
            requestAnimationFrame(() => void flow.fitView({ duration: viewDuration() }));
          }}
        >
          Tidy
        </Button>
      )}
      <Button
        variant="secondary"
        className={SMALL}
        aria-keyshortcuts={VIEW_KEYS.in}
        onClick={() => {
          act('in');
        }}
      >
        Zoom in
      </Button>
      <Button
        variant="secondary"
        className={SMALL}
        aria-keyshortcuts={VIEW_KEYS.out}
        onClick={() => {
          act('out');
        }}
      >
        Zoom out
      </Button>
      <Button
        variant="secondary"
        className={SMALL}
        aria-keyshortcuts={VIEW_KEYS.fit}
        onClick={() => {
          act('fit');
        }}
      >
        Fit
      </Button>
      <span ref={live} className="sr-only" aria-live="polite">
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
      position="bottom-left"
      pannable
      ariaLabel="Map of the whole workflow"
      onClick={(_event, at) => {
        void flow.setCenter(at.x, at.y, { zoom: flow.getZoom(), duration: viewDuration() });
      }}
    />
  );
}
