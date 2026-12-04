import { useEffect, useRef, type JSX } from 'react';
import { useMotion } from '../motion/use-motion.js';
import { StatusChip } from './status-chip.js';

/** A status chip that morphs in at `--dur-instant` when a poll changes it (REQ-352). */
export function LiveStatusChip(props: { status: string; labelled?: boolean }): JSX.Element {
  const [scope, play] = useMotion<HTMLSpanElement>();
  const previous = useRef(props.status);
  useEffect(() => {
    if (previous.current === props.status) return;
    previous.current = props.status;
    const handle = play(
      scope.current,
      { opacity: [0.4, 1], transform: ['scale(0.92)', 'scale(1)'] },
      { speed: 'instant' },
    );
    return () => {
      handle.stop();
    };
  }, [play, props.status, scope]);
  // A wrapper takes the scope, so StatusChip stays a plain component for every other screen.
  return (
    <span ref={scope} className="inline-flex">
      <StatusChip {...props} />
    </span>
  );
}
