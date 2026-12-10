// @vitest-environment jsdom
import '../support/dom.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { EnvironmentBadge } from '../../src/components/app-shell.js';
import { BUTTON_VARIANTS } from '../../src/components/button.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { openRun, renderConsole, renderSignedIn } from '../support/render.js';

const css = readFileSync(
  join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src/styles/global.css'),
  'utf8',
);
const ruleOf = (selector: string, after = 0): string => {
  const at = css.indexOf(`${selector} {`, after);
  if (at === -1) throw new Error(`no rule ${selector}`);
  return css.slice(at, css.indexOf('}', at));
};
const routes = {
  'GET /runs/run_1': () => json(200, runOf('wf_slow_fulfillment', { status: 'running' })),
  'GET /approvals?status=pending': () => json(200, []),
};

// Findings from the G4b screenshot review (#662).
describe('console polish (#662)', () => {
  it('REQ-240: a session’s Cancel run uses the destructive style, and a token tab keeps v1’s bare button', async () => {
    renderSignedIn({ hash: '#/runs/run_1', routes });
    await openRun('run_1');
    const destructive = BUTTON_VARIANTS.destructive.split(' ');
    const signedIn = await screen.findByRole('button', { name: 'Cancel run' });
    for (const c of destructive) expect(signedIn).toHaveClass(c);
  });

  it('REQ-035: a token tab’s Cancel run has no class, as in v1', async () => {
    renderConsole({ hash: '#/runs/run_1', routes });
    const button = await screen.findByRole('button', { name: 'Cancel run' });
    expect(button).not.toHaveAttribute('class');
  });

  it('REQ-241: the production badge takes the danger colours and the graded one stays quiet', () => {
    const { unmount } = render(<EnvironmentBadge profile="production" />);
    const prod = screen.getByText('production');
    expect(prod).toHaveClass('bg-danger-subtle', 'text-danger-text', 'border-danger-solid');
    unmount();
    render(<EnvironmentBadge profile="graded" />);
    const graded = screen.getByText('graded');
    expect(graded).toHaveClass('text-fg-muted');
    expect(graded.className).not.toMatch(/danger/);
  });

  it('REQ-242: a labelled status chip is set in sans, an api value stays mono', () => {
    expect(ruleOf('.status-badge')).toMatch(/font-family:\s*var\(--font-mono\)/);
    expect(ruleOf('.status-badge[data-labelled]')).toMatch(/font-family:\s*var\(--font-sans\)/);
  });

  it('REQ-084: selects get the field border, and checkboxes and radios the brand ink', () => {
    expect(ruleOf('  select')).toMatch(/border:\s*1px solid var\(--border-strong\)/);
    const choice = ruleOf("input[type='radio']", css.indexOf("  input[type='checkbox'],"));
    expect(choice).toMatch(/accent-color:\s*var\(--primary\)/);
    expect(choice).toMatch(/padding:\s*0/);
  });

  it('REQ-240: links in table cells are body text with a link-coloured underline', () => {
    // The rule after the shared `nav a, td a` sizing one.
    const rule = ruleOf('td a', css.indexOf('reads as visited'));
    expect(rule).toMatch(/color:\s*var\(--fg\)/);
    expect(rule).toMatch(/text-decoration-color:\s*var\(--link\)/);
  });

  it('REQ-241: the page column sits beside the nav at any width, and a "?" centres on its title', async () => {
    renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, { runs: [], next_cursor: null }) },
    });
    const title = await screen.findByRole('heading', { level: 1, name: 'Runs' });
    const main = screen.getByRole('main');
    expect(main).toHaveClass('max-w-[80rem]');
    expect(main).not.toHaveClass('mx-auto');
    expect(title).toHaveClass('m-0');
    // The "?" row centres on the words; the header below the row carries the margin (D-1986).
    expect(title.parentElement).toHaveClass('items-center');
    expect(title.parentElement).not.toHaveClass('mb-4');
    expect(title.closest('[data-page-header]')).toHaveClass('mb-4');
  });

  it('REQ-245: the run header’s duration is sans like its neighbours, and the graph gets the width until a step opens', async () => {
    const finished = runOf('wf_slow_fulfillment', {
      status: 'succeeded',
      duration_ms: 4_000,
      finished_at: '2026-11-27T10:00:04.000Z',
      steps: [stepOf({ step_seq: 1, node_id: 'create_shipment', type: 'order_action' })],
    });
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, finished) },
    });
    await openRun('run_1');
    // The header's details can land a render after the heading when the machine is busy (#838).
    const duration = (await screen.findByText('Duration', { selector: 'dt' })).nextElementSibling;
    expect(duration).toHaveTextContent('4.0 s');
    expect(duration).toHaveClass('tabular-nums');
    expect(duration?.querySelector('.font-mono')).toBeNull();
    const graph = await screen.findByRole('group', { name: 'Run graph' });
    expect(graph).toHaveClass('h-[32rem]');
    const columns = screen.getByRole('heading', { name: 'Graph' }).closest('section')
      ?.parentElement?.parentElement;
    expect(columns?.className).not.toMatch(/xl:grid-cols/);
  });

  it('REQ-246: the saved view name field sizes to the facet column, not to 20 characters', async () => {
    renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, { runs: [], next_cursor: null }) },
    });
    const name = await screen.findByRole('textbox', { name: 'View name' });
    expect(name).toHaveAttribute('size', '1');
    expect(name).toHaveClass('min-w-0', 'flex-1');
  });
});
