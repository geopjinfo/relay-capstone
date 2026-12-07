import { animate } from 'motion/mini';
import { CAPTIONS, HINTS } from './copy.js';
import { drawGraph } from './graph.js';
import {
  SHOWCASE_IDS,
  START,
  beatsOf,
  canRestart,
  isShowcase,
  isShowcaseId,
  skippedNodes,
  step,
  transcriptOf,
  type Beat,
  type DemoRun,
  type NodeState,
  type PlayerAction,
  type PlayerState,
  type Showcase,
  type ShowcaseId,
} from './model.js';

/** How long a visitor reads each beat. */
export const BEAT_MS = 1_400;

/** Reads a tab's recording, shipped next to the page; only opened tabs are fetched. */
export type LoadShowcase = (id: ShowcaseId) => Promise<unknown>;

const fetchShowcase: LoadShowcase = async (id) => {
  const res = await fetch(`/demo/${id}.json`);
  if (!res.ok) throw new Error(`demo ${id}: ${String(res.status)}`);
  return res.json();
};

/**
 * Wires the landing demo (REQ-392, REQ-508) to the page. Without this script the section still
 * reads: the refund showcase is drawn finished and its transcript lists every step, so the script
 * adds the tabs and playback.
 */
export function mountDemo(root: HTMLElement, load: LoadShowcase = fetchShowcase): () => void {
  const q = (name: string): string => `[data-demo="${name}"]`;
  const toggle = root.querySelector<HTMLButtonElement>(q('toggle'));
  const moment = root.querySelector<HTMLButtonElement>(q('restart'));
  const status = root.querySelector<HTMLElement>(q('status'));
  const transcript = root.querySelector<HTMLOListElement>(q('transcript'));
  const controls = root.querySelector<HTMLElement>(q('controls'));
  const tablist = root.querySelector<HTMLElement>(q('tabs'));
  const panel = root.querySelector<HTMLElement>(q('panel'));
  const caption = root.querySelector<HTMLElement>(q('caption'));
  const hint = root.querySelector<HTMLElement>(q('hint'));
  const svg = root.querySelector<SVGSVGElement>('svg[data-demo="graph"]');
  if (
    !toggle ||
    !moment ||
    !status ||
    !transcript ||
    !controls ||
    !tablist ||
    !panel ||
    !caption ||
    !hint ||
    !svg
  )
    return () => undefined;
  const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const cache = new Map<ShowcaseId, Showcase>();

  let showcase: Showcase | null = null;
  let run: DemoRun | null = null;
  let beats: Beat[] = [];
  let skipped = new Set<string>();
  let state: PlayerState = START;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let opening = 0;

  const nodes = (): SVGGElement[] => [...svg.querySelectorAll<SVGGElement>('[data-node]')];

  const stateOf = (node: string): NodeState => {
    if (skipped.has(node)) return 'skipped';
    let current: NodeState = 'idle';
    for (const beat of beats.slice(0, state.shown)) if (beat.node === node) current = beat.state;
    return current;
  };

  const momentReady = (): boolean =>
    showcase?.moment === 'injection'
      ? showcase.injection !== undefined && run !== showcase.injection
      : canRestart(state, beats);

  const render = (): void => {
    for (const el of nodes()) {
      const next = stateOf(el.dataset['node'] ?? '');
      if (el.dataset['state'] === next) continue;
      el.dataset['state'] = next;
      if (!reduced.matches && (next === 'running' || next === 'done'))
        animate(
          el,
          { opacity: [0.4, 1], transform: ['translateY(4px)', 'none'] },
          { duration: 0.24 },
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
    const finished = beats.length > 0 && state.shown >= beats.length;
    toggle.textContent = state.live ? 'Pause' : finished ? 'Replay' : 'Play';
    toggle.setAttribute('aria-disabled', String(run === null));
    if (run !== null) status.textContent = state.live ? 'Live' : finished ? 'Finished' : 'Paused';
    moment.setAttribute('aria-disabled', String(!momentReady()));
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

  const use = (next: DemoRun, live: boolean): void => {
    clearTimeout(timer);
    run = next;
    beats = beatsOf(next);
    skipped = new Set(
      skippedNodes(
        next,
        nodes().map((n) => n.dataset['node'] ?? ''),
      ),
    );
    state = live ? { ...START, live: true } : START;
    transcript.replaceChildren();
    for (const el of nodes()) delete el.dataset['state'];
    render();
    schedule();
  };

  const select = async (id: ShowcaseId, how: 'start' | 'click' | 'key'): Promise<void> => {
    for (const tab of tabs) {
      const on = tab.dataset['tab'] === id;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      if (on) {
        panel.setAttribute('aria-labelledby', tab.id);
        if (how === 'key') tab.focus();
      }
    }
    // A deep link (`/#triage`) opens its tab; picking a tab updates it without a history entry.
    if (how !== 'start') history.replaceState(null, '', `#${id}`);
    const ticket = (opening += 1);
    clearTimeout(timer);
    run = null;
    state = START;
    render();
    caption.textContent = CAPTIONS[id];
    status.textContent = 'Loading';
    let loaded = cache.get(id);
    if (loaded === undefined) {
      try {
        const raw = await load(id);
        if (!isShowcase(raw, id)) throw new Error(`demo ${id}: not a showcase recording`);
        loaded = raw;
        cache.set(id, raw);
      } catch {
        if (ticket === opening) status.textContent = 'Couldn’t load this recording';
        return;
      }
    }
    // A later pick won while this one loaded.
    if (ticket !== opening) return;
    showcase = loaded;
    drawGraph(svg, loaded.graph);
    hint.textContent = HINTS[loaded.moment];
    moment.textContent = loaded.moment === 'injection' ? 'Try an injection' : 'Restart worker';
    use(loaded.run, false);
  };

  const listeners = new AbortController();
  const { signal } = listeners;
  toggle.addEventListener(
    'click',
    () => {
      if (run === null) return;
      const finished = state.shown >= beats.length;
      dispatch(state.live ? 'pause' : finished ? 'replay' : 'play');
    },
    { signal },
  );
  moment.addEventListener(
    'click',
    () => {
      if (!momentReady()) return;
      if (showcase?.moment === 'injection' && showcase.injection !== undefined)
        use(showcase.injection, true);
      else dispatch('restart');
    },
    { signal },
  );
  for (const tab of tabs)
    tab.addEventListener(
      'click',
      () => {
        const id = tab.dataset['tab'] ?? '';
        if (isShowcaseId(id)) void select(id, 'click');
      },
      { signal },
    );
  tablist.addEventListener(
    'keydown',
    (event) => {
      const current = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
      const last = tabs.length - 1;
      const to =
        event.key === 'ArrowRight'
          ? current === last
            ? 0
            : current + 1
          : event.key === 'ArrowLeft'
            ? current === 0
              ? last
              : current - 1
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? last
                : -1;
      const id = tabs[to]?.dataset['tab'] ?? '';
      if (to === -1 || !isShowcaseId(id)) return;
      event.preventDefault();
      void select(id, 'key');
    },
    { signal },
  );
  window.addEventListener(
    'hashchange',
    () => {
      const id = location.hash.slice(1);
      if (isShowcaseId(id)) void select(id, 'start');
    },
    { signal },
  );

  panel.setAttribute('role', 'tabpanel');
  tablist.hidden = false;
  controls.hidden = false;
  const linked = location.hash.slice(1);
  void select(isShowcaseId(linked) ? linked : SHOWCASE_IDS[0], 'start');
  return () => {
    clearTimeout(timer);
    listeners.abort();
  };
}

const root = document.getElementById('demo');
if (root !== null) mountDemo(root);
