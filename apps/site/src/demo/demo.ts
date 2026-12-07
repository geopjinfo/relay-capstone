import { animate } from 'motion/mini';
import { EXPENSE_RUN } from './expense-run.js';
import {
  START,
  beatsOf,
  canRestart,
  skippedNodes,
  step,
  transcriptOf,
  type DemoRun,
  type NodeState,
  type PlayerAction,
  type PlayerState,
} from './model.js';

/** How long a visitor reads each beat. */
export const BEAT_MS = 1_400;

/**
 * Wires the landing demo (REQ-392) to the page. Without this script the section still reads: the
 * DAG is drawn finished and the transcript lists every step, so the script only adds playback.
 */
export function mountDemo(root: HTMLElement, run: DemoRun = EXPENSE_RUN): () => void {
  const beats = beatsOf(run);
  const toggle = root.querySelector<HTMLButtonElement>('[data-demo="toggle"]');
  const restart = root.querySelector<HTMLButtonElement>('[data-demo="restart"]');
  const status = root.querySelector<HTMLElement>('[data-demo="status"]');
  const transcript = root.querySelector<HTMLOListElement>('[data-demo="transcript"]');
  const controls = root.querySelector<HTMLElement>('[data-demo="controls"]');
  if (!toggle || !restart || !status || !transcript || !controls) return () => undefined;
  const nodes = [...root.querySelectorAll<SVGGElement>('[data-node]')];
  const skipped = new Set(
    skippedNodes(
      run,
      nodes.map((n) => n.dataset['node'] ?? ''),
    ),
  );
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let state: PlayerState = START;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stateOf = (node: string): NodeState => {
    if (skipped.has(node)) return 'skipped';
    let current: NodeState = 'idle';
    for (const beat of beats.slice(0, state.shown)) if (beat.node === node) current = beat.state;
    return current;
  };

  const render = (): void => {
    for (const el of nodes) {
      const node = el.dataset['node'] ?? '';
      const next = stateOf(node);
      if (el.dataset['state'] === next) continue;
      el.dataset['state'] = next;
      if (!reduced.matches && (next === 'running' || next === 'done'))
        animate(
          el,
          { opacity: [0.4, 1], transform: ['translateY(4px)', 'none'] },
          {
            duration: 0.24,
          },
        );
    }
    const lines = transcriptOf(state, beats);
    // A restart only adds lines, so the log announces just the new ones; Replay starts it over.
    if (transcript.children.length > lines.length) transcript.replaceChildren();
    for (const line of lines.slice(transcript.children.length)) {
      const item = document.createElement('li');
      item.textContent = line;
      transcript.append(item);
    }
    const finished = state.shown >= beats.length;
    toggle.textContent = state.live ? 'Pause' : finished ? 'Replay' : 'Play';
    status.textContent = state.live ? 'Live' : finished ? 'Finished' : 'Paused';
    restart.setAttribute('aria-disabled', String(!canRestart(state, beats)));
  };

  const schedule = (): void => {
    clearTimeout(timer);
    if (!state.live) return;
    timer = setTimeout(() => {
      dispatch('tick');
    }, BEAT_MS);
  };

  const dispatch = (action: PlayerAction): void => {
    state = step(state, action, beats);
    render();
    schedule();
  };

  const listeners = new AbortController();
  toggle.addEventListener(
    'click',
    () => {
      const finished = state.shown >= beats.length;
      dispatch(state.live ? 'pause' : finished ? 'replay' : 'play');
    },
    { signal: listeners.signal },
  );
  restart.addEventListener(
    'click',
    () => {
      if (canRestart(state, beats)) dispatch('restart');
    },
    { signal: listeners.signal },
  );

  // The static page shows the finished run; playback starts from the trigger.
  transcript.replaceChildren();
  for (const el of nodes) el.dataset['state'] = stateOf(el.dataset['node'] ?? '');
  controls.hidden = false;
  render();
  return () => {
    clearTimeout(timer);
    listeners.abort();
  };
}

const root = document.getElementById('demo');
if (root !== null) mountDemo(root);
