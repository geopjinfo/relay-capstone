import { animate } from 'motion/mini';
import { mountCounters } from '../counters/count-up.js';
import { mountTemplateFilter } from '../templates/filter.js';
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
  // The promise is kept, so a tab picked again mid-load waits on the same request. A failed one
  // is dropped, so picking the tab again retries.
  const cache = new Map<ShowcaseId, Promise<Showcase>>();
  const fetchOnce = (id: ShowcaseId): Promise<Showcase> => {
    const known = cache.get(id);
    if (known !== undefined) return known;
    const pending = load(id).then((raw) => {
      if (!isShowcase(raw, id)) throw new Error(`demo ${id}: not a showcase recording`);
      return raw;
    });
    cache.set(id, pending);
    pending.catch(() => cache.delete(id));
    return pending;
  };
  let selectedId: ShowcaseId | null = null;
  const say = (text: string): void => {
    // The status is a live region: only a change is announced.
    if (status.textContent !== text) status.textContent = text;
  };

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
    showcase !== null &&
    run !== null &&
    (showcase.moment === 'injection'
      ? showcase.injection !== undefined && run !== showcase.injection
      : canRestart(state, beats));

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
    if (run !== null) say(state.live ? 'Live' : finished ? 'Finished' : 'Paused');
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
    selectedId = id;
    clearTimeout(timer);
    // Nothing of the last tab stays playable while this one loads, or if it fails.
    showcase = null;
    run = null;
    beats = [];
    state = START;
    svg.replaceChildren();
    transcript.replaceChildren();
    hint.textContent = '';
    render();
    caption.textContent = CAPTIONS[id];
    moment.textContent = id === 'triage' ? 'Try an injection' : 'Restart worker';
    say('Loading');
    let loaded: Showcase;
    try {
      loaded = await fetchOnce(id);
    } catch {
      if (ticket === opening) say('Couldn’t load this recording');
      return;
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
      // Picking a tab sets the hash itself; only a link to another tab switches.
      if (!isShowcaseId(id) || id === selectedId) return;
      if (typeof root.scrollIntoView === 'function') root.scrollIntoView();
      void select(id, 'start');
    },
    { signal },
  );

  panel.setAttribute('role', 'tabpanel');
  tablist.hidden = false;
  controls.hidden = false;
  const linked = location.hash.slice(1);
  // No element carries a tab's id, so a deep link brings the demo into view itself.
  if (isShowcaseId(linked) && typeof root.scrollIntoView === 'function') root.scrollIntoView();
  void select(isShowcaseId(linked) ? linked : SHOWCASE_IDS[0], 'start');
  return () => {
    clearTimeout(timer);
    listeners.abort();
  };
}

const root = document.getElementById('demo');
if (root !== null) mountDemo(root);
// The page's one script also wires the template filter, so the site still ships one file.
const templates = document.getElementById('templates');
if (templates !== null) mountTemplateFilter(templates);
// And the measured numbers' count-up (D-2160).
const measured = document.querySelector('.measured');
if (measured !== null) mountCounters(measured);
