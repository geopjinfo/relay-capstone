// Runs every way the console animates under the console's CSP (REQ-349, ADR-0005), and records
// each step on window.__motionSmoke so the browser test can check that all of them ran.
import { animate } from 'motion/mini';
import { AnimatePresence, domAnimation, LazyMotion, m } from 'motion/react';
import { useAnimate } from 'motion/react-mini';
import {
  createElement as h,
  startTransition,
  useEffect,
  useState,
  ViewTransition,
  type JSX,
} from 'react';
import { createRoot } from 'react-dom/client';

declare global {
  interface Window {
    __motionSmoke?: string[];
  }
}

const steps: string[] = [];
window.__motionSmoke = steps;
const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function TierTwo(): JSX.Element {
  const [scope, run] = useAnimate<HTMLDivElement>();
  useEffect(() => {
    void run(scope.current, { opacity: [0, 1] }, { duration: 0.08 }).then(() => {
      steps.push('react-mini useAnimate');
    });
  }, [run, scope]);
  return h('div', { ref: scope }, 'tier 2');
}

function TierThree(props: { show: boolean }): JSX.Element {
  return h(
    LazyMotion,
    { features: domAnimation, strict: true },
    h(
      AnimatePresence,
      {
        mode: 'wait',
        onExitComplete: () => {
          steps.push('m.div exit');
        },
      },
      props.show
        ? h(m.div, {
            key: 'panel',
            initial: { opacity: 0 },
            animate: { opacity: 1 },
            exit: { opacity: 0, transition: { duration: 0.08 } },
            children: 'tier 3',
          })
        : null,
    ),
  );
}

function App(): JSX.Element {
  const [show, setShow] = useState(true);
  const [page, setPage] = useState('a');
  useEffect(() => {
    const t = setTimeout(() => {
      setShow(false);
      startTransition(() => {
        setPage('b');
      });
    }, 150);
    return () => {
      clearTimeout(t);
    };
  }, []);
  useEffect(() => {
    if (page === 'b') steps.push('ViewTransition');
  }, [page]);
  return h(
    'div',
    null,
    h(TierTwo),
    h(TierThree, { show }),
    h(ViewTransition, null, h('p', { key: page }, `page ${page}`)),
  );
}

async function main(): Promise<void> {
  const box = document.getElementById('box');
  if (box === null) throw new Error('no box');
  await animate(
    box,
    { opacity: [0, 1], transform: ['none', 'translateX(4px)'] },
    { duration: 0.08 },
  );
  steps.push('mini animate');
  box.style.setProperty('--flash', '1');
  steps.push('style.setProperty');
  const root = document.getElementById('root');
  if (root === null) throw new Error('no root');
  createRoot(root).render(h(App));
  await pause(250);
  const smil = document.querySelector('animate');
  if (smil instanceof SVGAnimationElement && smil.getCurrentTime() > 0) steps.push('SMIL');
}

void main();
