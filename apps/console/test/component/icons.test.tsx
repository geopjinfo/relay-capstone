// @vitest-environment jsdom
import '../support/dom.js';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  CircleCheck,
  CircleSlash,
  CircleX,
  Clock,
  Hand,
  ICON,
  LoaderCircle,
} from '../../src/components/icons.js';
import { NODE_TYPE_ICONS, NodeTypeIcon } from '../../src/components/node-type-icon.js';
import { STATUS_ICONS, StatusChip } from '../../src/components/status-chip.js';

// jsdom's import.meta.url isn't a file URL, so find the files from the working directory.
const repoDir = process.cwd().replace(/\/apps\/console$/, '');
const consoleDir = join(repoDir, 'apps/console');

// Paths use forward slashes on every OS, so the skip rule below matches on Windows too.
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path.split(sep).join('/')] : [];
  });
}

describe('icon system (REQ-304)', () => {
  it('REQ-304: Lucide is the one icon set, imported only through icons.ts', () => {
    const pkg = readFileSync(join(consoleDir, 'package.json'), 'utf8');
    const deps = [...pkg.matchAll(/^\s+"([^"]+)":\s*"[^"]*",?$/gm)].map((m) => m[1] ?? '');
    expect(deps).toContain('react');
    const iconSets = deps.filter((d) =>
      /icons|heroicons|phosphor|tabler|feather|fontawesome|remixicon|lucide/.test(d),
    );
    expect(iconSets).toEqual(['lucide-react']);
    const skipped: string[] = [];
    for (const file of sourceFiles(join(consoleDir, 'src'))) {
      if (file.endsWith('/components/icons.ts')) {
        skipped.push(file);
        continue;
      }
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/['"]lucide-react/);
    }
    // icons.ts itself must be found and skipped, or a path mismatch would scan it and fail late.
    expect(skipped).toHaveLength(1);
  });

  it('REQ-304: icons draw at stroke 1.5 and are hidden from assistive tech', () => {
    expect(ICON.strokeWidth).toBe(1.5);
    expect(ICON['aria-hidden']).toBe(true);
  });

  it('REQ-304: each run status has the brand C icon', () => {
    expect(STATUS_ICONS).toMatchObject({
      queued: Clock,
      running: LoaderCircle,
      waiting_approval: Hand,
      succeeded: CircleCheck,
      failed: CircleX,
      cancelled: CircleSlash,
    });
  });

  it('REQ-304: a running chip spins only with motion allowed, and shows circle-dot when reduced', () => {
    const { container } = render(<StatusChip status="running" />);
    const icons = container.querySelectorAll('svg');
    expect(icons).toHaveLength(2);
    expect(icons[0]?.getAttribute('class')).toMatch(/lucide-loader-circle/);
    expect(icons[0]?.getAttribute('class')).toMatch(/motion-cut:hidden/);
    expect(icons[1]?.getAttribute('class')).toMatch(/lucide-circle-dot/);
    expect(icons[1]?.getAttribute('class')).toMatch(/motion-cut:inline/);
  });

  it('REQ-304: every node type in the catalog has its own icon', () => {
    const catalog: unknown = JSON.parse(
      readFileSync(join(repoDir, 'pack/data/node_catalog.json'), 'utf8'),
    );
    const nodes =
      typeof catalog === 'object' && catalog !== null && 'nodes' in catalog ? catalog.nodes : [];
    const types = (Array.isArray(nodes) ? nodes : []).map((n: unknown) =>
      typeof n === 'object' && n !== null && 'type' in n ? String(n.type) : '',
    );
    expect(types.length).toBeGreaterThan(0);
    expect(Object.keys(NODE_TYPE_ICONS).sort()).toEqual([...types].sort());
    expect(new Set(Object.values(NODE_TYPE_ICONS)).size).toBe(types.length);
  });

  it('REQ-304: a node type shows by icon and name, never by a colour bar', () => {
    const { container } = render(<NodeTypeIcon type="approval" />);
    const svg = container.querySelector('svg');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(container.textContent).toBe('approval');
    // The type's only marks are the icon and its name: no colour, border or background classes.
    for (const el of container.querySelectorAll('*')) {
      expect(el.getAttribute('class') ?? '').not.toMatch(/\b(bg|border|text)-(?!xs|sm)[a-z-]+/);
    }
  });

  it('REQ-304: an unknown node type still renders, with a neutral icon', () => {
    const { container } = render(<NodeTypeIcon type="custom_step" />);
    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.textContent).toBe('custom_step');
  });

  it('REQ-304: the run waterfall shows each step type as icon and name', () => {
    const waterfall = readFileSync(join(consoleDir, 'src/components/run-waterfall.tsx'), 'utf8');
    expect(waterfall).toMatch(/<NodeTypeIcon type=\{step\.type\} tile \/>/);
    expect(waterfall).not.toMatch(/>\{step\.type\}</);
  });
});
