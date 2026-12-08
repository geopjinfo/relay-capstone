import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { claimProblems } from '../../../console/src/copy/copy.js';

const html = readFileSync(fileURLToPath(new URL('../../index.html', import.meta.url)), 'utf8');

/** The page's readable text: tags dropped, entities left, whitespace folded. */
function text(fragment: string): string {
  return fragment
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function proofItems(): { id: string; body: string }[] {
  return [...html.matchAll(/<li class="proof-item" id="([^"]+)">([\s\S]*?)<\/li>/g)].map((m) => ({
    id: m[1] ?? '',
    body: m[2] ?? '',
  }));
}

describe('proof points (REQ-393)', () => {
  it('REQ-393: the five parts of the promise appear in the brand order', () => {
    const headings = proofItems().map((p) => text(/<h3>([\s\S]*?)<\/h3>/.exec(p.body)?.[1] ?? ''));
    expect(headings).toEqual([
      'Every run finishes',
      'Without repeating a step',
      'You decide',
      'The AI stays in bounds',
      'You can show how',
    ]);
  });

  it('REQ-393: each part names the product screen that proves it, with a text description', () => {
    const captions = proofItems().map((p) =>
      text(/<figcaption>([\s\S]*?)<\/figcaption>/.exec(p.body)?.[1] ?? ''),
    );
    expect(captions).toEqual([
      'The run timeline',
      'The step inspector',
      'The approval card',
      'The AI step',
      'The run page',
    ]);
    for (const p of proofItems()) {
      const alt = /\salt="([^"]+)"/.exec(p.body)?.[1] ?? '';
      expect(alt.length, p.id).toBeGreaterThan(40);
    }
  });

  it('REQ-393: each screen shows the product fact in the console words', () => {
    const [finishes, once, decide, ai] = proofItems().map((p) => p.body);
    expect(finishes).toContain('HTTP 503 on attempt 1 and HTTP 200 on attempt 2');
    expect(text(once ?? '')).toContain('{run_id}:{step_seq}');
    expect(text(once ?? '')).toMatch(/a service that honours the key acted on it at most once/i);
    expect(once).toContain('succeeded on attempt 2, with the idempotency key');
    expect(decide).toContain('with Reject and Approve buttons');
    expect(ai).toContain('not one of the allowed values refund_request, complaint and question');
  });

  it('REQ-393: every sentence on the page passes the brand claims check', () => {
    const body = /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? '';
    const labels = [...html.matchAll(/(?:aria-label|alt|content|title)="([^"]+)"/g)].map(
      (m) => m[1] ?? '',
    );
    const problems = [text(body), ...labels].flatMap((t) =>
      t
        .split(/(?<=[.:])\s+/)
        .flatMap((sentence) => claimProblems(sentence).map((why) => `"${sentence}": ${why}`)),
    );
    expect(problems).toEqual([]);
    expect(text(body)).not.toMatch(/exactly[- ]once/i);
    // "Once" only as what a service that honours the key does, never as "sent once".
    expect(text(body) + labels.join(' ')).not.toMatch(/sent once/i);
  });

  it('REQ-393: says where the screens come from, and shows nothing the product lacks', () => {
    expect(text(html)).toContain(
      'The screens below are taken from the console, running the seeded support ticket triage workflow.',
    );
    expect(html).not.toMatch(/download (the )?trace/i);
    expect(html).not.toMatch(/keeps its full trace/i);
  });
});
