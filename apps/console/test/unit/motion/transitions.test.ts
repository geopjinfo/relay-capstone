// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { clearRunLink, handleSkip, nameRunLink } from '../../../src/motion/transitions.js';

describe('view transitions (REQ-351)', () => {
  it('REQ-351: a transition skipped by the next navigation is handled; any other failure still surfaces', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    handleSkip({
      ready: Promise.reject(new DOMException('Transition was skipped', 'AbortError')),
      finished: Promise.resolve(),
    });
    handleSkip({
      ready: Promise.reject(new DOMException('Duplicate name', 'InvalidStateError')),
      finished: Promise.resolve(),
    });
    await new Promise((r) => setTimeout(r, 0));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).toHaveBeenCalledTimes(1);
    expect(String(unhandled.mock.calls[0]?.[0])).toMatch(/Duplicate name/);
  });

  it('REQ-351: a plain click on a run link names that link run-id, and only that one', () => {
    document.body.innerHTML =
      '<a id="run" href="#/runs/run_1"><span>run_1</span></a><a id="wf" href="#/workflows/wf_a">wf</a>';
    const run = document.getElementById('run');
    const wf = document.getElementById('wf');
    if (run === null || wf === null) throw new Error('fixture');
    const name = (el: HTMLElement) => el.style.viewTransitionName;
    const at = (el: Element, init: MouseEventInit = {}) => {
      const event = new MouseEvent('click', { button: 0, bubbles: true, ...init });
      Object.defineProperty(event, 'target', { value: el });
      nameRunLink(event);
    };
    at(wf);
    expect(name(wf)).toBe('');
    at(run.querySelector('span') ?? run, { ctrlKey: true });
    expect(name(run)).toBe('');
    at(run.querySelector('span') ?? run);
    expect(name(run)).toBe('run-id');
    clearRunLink();
    expect(name(run)).toBe('');
    // On a run page the heading already holds the name, so a second one would abort the transition.
    document.body.insertAdjacentHTML('beforeend', '<h1 id="run-title">Run run_1</h1>');
    at(run);
    expect(name(run)).toBe('');
  });
});
