import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { claimProblems } from '../../../console/src/copy/copy.js';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const html = read('../../index.html');
const css = read('../../src/site.css');

const text = (fragment: string): string =>
  fragment
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

function steps(): { id: string; body: string }[] {
  return [...html.matchAll(/<li class="how-step" id="([^"]+)">([\s\S]*?)<\/li>/g)].map((m) => ({
    id: m[1] ?? '',
    body: m[2] ?? '',
  }));
}

/** The bodies of the CSS rules whose whole selector is `selector`, joined. */
function rulesFor(selector: string): string {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').trim() === selector)
    .map((m) => m[2] ?? '')
    .join('\n');
}

describe('how it works in three steps (REQ-394)', () => {
  it('REQ-394: three steps in order, Build, Test, Run with approvals, after the proof points', () => {
    expect(html).toMatch(/<h2 id="how-title">How it works in three steps<\/h2>/);
    const headings = steps().map((s) => text(/<h3>([\s\S]*?)<\/h3>/.exec(s.body)?.[1] ?? ''));
    expect(headings).toEqual(['1 Build', '2 Test', '3 Run with approvals']);
    expect(html.indexOf('id="how-title"')).toBeGreaterThan(html.indexOf('id="proof-title"'));
    expect(html.indexOf('id="how-title"')).toBeLessThan(html.indexOf('id="audiences-title"'));
  });

  it('REQ-394: each clip draws its console screen and describes it in text', () => {
    const captions = steps().map((s) =>
      text(/<figcaption>([\s\S]*?)<\/figcaption>/.exec(s.body)?.[1] ?? ''),
    );
    expect(captions).toEqual([
      'The builder canvas',
      'The simulator',
      'The approval card on a phone',
    ]);
    for (const s of steps()) {
      expect(s.body, s.id).toMatch(
        /<div\s+class="clip[^"]*"\s+role="img"\s+aria-label="[^"]{40,}"/,
      );
    }
    expect(html).toContain('The clips are drawings of the console');
  });

  it('REQ-394: the canvas clip joins trigger, AI, approval and refund steps in the canvas words', () => {
    const [build = ''] = steps().map((s) => text(s.body));
    expect(build).toMatch(/Trigger Webhook AI classify Approval manager_ok App or API refund/);
    // The canvas has no drag-to-connect; a step goes where the picker was opened.
    expect(build).not.toMatch(/connect them/i);
  });

  it('REQ-394: each clip description passes the brand claims check', () => {
    const labels = steps().map((s) => /aria-label="([^"]+)"/.exec(s.body)?.[1] ?? '');
    const problems = labels.flatMap((l) =>
      l.split(/(?<=[.:])\s+/).flatMap((sentence) => claimProblems(sentence)),
    );
    expect(problems).toEqual([]);
    expect(labels.join(' ')).not.toMatch(/sent once|exactly[- ]once/i);
  });

  it('REQ-394: the simulator clip says what would happen, never what did', () => {
    const [, test = ''] = steps().map((s) => text(s.body));
    expect(test).toContain('would wait for approval');
    expect(test).toContain('Nothing is sent');
    expect(test.replace('Nothing is sent', '')).not.toMatch(/\b(sent|refunded|succeeded)\b/i);
  });

  it('REQ-394: the phone card asks twice, as the console does: Approve, then Confirm approve', () => {
    const [, , run = ''] = steps().map((s) => text(s.body));
    expect(run).toContain('Approve');
    expect(run).toContain('Confirm approve');
    expect(run).toContain('Reject');
  });

  it('REQ-394: clips follow the scroll, play once, and only move opacity and transform', () => {
    const frames = rulesFor('.clip .frame');
    expect(frames).toMatch(/animation-timeline:\s*--clip/);
    expect(frames).toMatch(/animation:\s*settle linear both/);
    expect(rulesFor('.clip')).toMatch(/view-timeline-name:\s*--clip/);
    // Clips use the reveal keyframes, which move only opacity and transform.
    const settle = /@keyframes settle\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    const props = [...settle.matchAll(/([a-z-]+):/g)].map((m) => m[1]);
    expect(new Set(props)).toEqual(new Set(['opacity', 'transform']));
    expect(css).not.toMatch(/animation-iteration-count|infinite/);
  });

  it('REQ-394: the motion sits behind scroll-timeline support and no-preference, so reduced motion shows the final frame', () => {
    const block = /@supports \(animation-timeline: view\(\)\) \{([\s\S]*?)\n\}\n/.exec(css)?.[1];
    expect(block).toBeDefined();
    expect(block).toContain('prefers-reduced-motion: no-preference');
    expect(block).toContain('.clip .frame');
    // Outside that block a frame is simply drawn.
    expect(css.replace(block ?? '', '')).not.toMatch(/\.clip \.frame[^{]*\{[^}]*opacity:\s*0/);
  });
});
