import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../src', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx?$/.test(e.name) ? [path] : [];
  });
}

const files = sources(src).map((path) => ({
  path: relative(src, path).split('\\').join('/'),
  text: readFileSync(path, 'utf8'),
}));

/** Files whose text matches, other than the shared home itself. */
function copies(pattern: RegExp, home: string): string[] {
  return files.filter((f) => f.path !== home && pattern.test(f.text)).map((f) => f.path);
}

describe('shared console parts (REQ-795)', () => {
  it('REQ-795: plural is defined only in app/format.ts', () => {
    expect(copies(/\b(?:const|function)\s+plural\b/, 'app/format.ts')).toEqual([]);
  });

  it('REQ-795: micros are split into dollars only in app/format.ts', () => {
    expect(copies(/\.slice\(\s*-6\s*\)/, 'app/format.ts')).toEqual([]);
  });
});

/** Every dialog popup or backdrop's className, with the file it's in. */
function dialogClasses(): { path: string; part: string; value: string }[] {
  const tag = /<(?:Alert)?Dialog\.(Popup|Backdrop)\b[\s\S]*?className=(\S+)/g;
  return files.flatMap((f) =>
    [...f.text.matchAll(tag)].map((m) => ({ path: f.path, part: m[1] ?? '', value: m[2] ?? '' })),
  );
}

// Templates' side sheet sits in a screen another change is restyling; it moves to SHEET_POPUP next.
const DIALOG_WAIVED = new Set(['routes/templates-page.tsx']);

describe('dialog frame (REQ-795)', () => {
  it('REQ-795: every dialog popup and backdrop takes its classes from components/dialog-frame.ts', () => {
    const found = dialogClasses();
    expect(found.length).toBeGreaterThanOrEqual(12);
    const local = found.filter(
      (d) =>
        !DIALOG_WAIVED.has(d.path) &&
        !(d.part === 'Backdrop'
          ? d.value.startsWith('{DIALOG_BACKDROP}')
          : /^\{(dialogPopup\(|SHEET_POPUP\})/.test(d.value)),
    );
    expect(local).toEqual([]);
  });
});

// Screens another change is restyling; each moves to components/field.ts as it lands.
const FIELD_WAIVED = new Set([
  'routes/ai-requests-page.tsx',
  'routes/audit-page.tsx',
  'routes/org/org-audit-page.tsx',
  'routes/tenant-secrets.tsx',
  'routes/use-template-page.tsx',
]);

describe('field classes (REQ-795)', () => {
  it('REQ-795: no file keeps its own input, label or field class constant', () => {
    const local = files
      // A shared component may name its own internals; the settings forms keep their own home.
      .filter((f) => !f.path.startsWith('components/') && f.path !== 'routes/settings-controls.tsx')
      .filter((f) => !FIELD_WAIVED.has(f.path))
      .filter((f) => /\bconst\s+[A-Z_]*(?:INPUT|LABEL|FIELD)\s*=\s*['"`]/.test(f.text))
      .map((f) => f.path);
    expect(local).toEqual([]);
  });

  it('REQ-795: the waiver list only names files that still need it', () => {
    for (const path of FIELD_WAIVED) {
      const file = files.find((f) => f.path === path);
      expect(file?.text ?? '', path).toMatch(/\bconst\s+[A-Z_]*(?:INPUT|LABEL|FIELD)\s*=\s*['"`]/);
    }
  });
});

const FRAME = /rounded-control border border-border(?:-strong)? bg-surface/g;
/**
 * Hand-written box class lists left on main (REQ-795). Lower it when a change moves boxes onto
 * components/card.ts or Panel; it may never rise.
 */
const FRAME_CEILING = 68;

// Settings and system screens another change is restyling; they move to CARD as they land.
const CARD_WAIVED = new Set(['routes/runtime-settings-page.tsx', 'routes/system-health.tsx']);

describe('card classes (REQ-795)', () => {
  it('REQ-795: hand-written box class lists only go down', () => {
    const count = files
      .filter((f) => f.path !== 'components/card.ts' && f.path !== 'components/field.ts')
      .reduce((n, f) => n + (f.text.match(FRAME) ?? []).length, 0);
    expect(count, 'use CARD, MENU_POPUP, POPOVER or Panel').toBeLessThanOrEqual(FRAME_CEILING);
  });

  it('REQ-795: no file outside components/ keeps its own card or box constant', () => {
    const local = files
      .filter((f) => !f.path.startsWith('components/') && f.path !== 'routes/settings-controls.tsx')
      .filter((f) => !CARD_WAIVED.has(f.path))
      .filter((f) =>
        /\bconst\s+[A-Z_]*(?:CARD|PANEL|BOX|FRAME|TILE)\s*=\s*['"`][^'"`]*\bborder\b/.test(f.text),
      )
      .map((f) => f.path);
    expect(local).toEqual([]);
  });
});

const ARBITRARY_SIZE = /\btext-\[[0-9.]+(?:px|rem|em)\]/g;
/** Arbitrary font sizes left on main (REQ-795): use the scale (`text-2xs` is 11 px). Only falls. */
const ARBITRARY_SIZE_CEILING = 7;

describe('type scale (REQ-795)', () => {
  it('REQ-795: arbitrary font sizes only go down', () => {
    const count = files.reduce((n, f) => n + (f.text.match(ARBITRARY_SIZE) ?? []).length, 0);
    expect(count, 'use text-2xs, text-xs or another step').toBeLessThanOrEqual(
      ARBITRARY_SIZE_CEILING,
    );
  });
});

const MAX_LINES = 700;
/** Files already past the cap (REQ-795): split them when next touched, then drop them here. */
const LONG_FILES = new Set([
  'api/endpoints.ts',
  'app/route-tree.tsx',
  'builder/builder-editor.tsx',
  'builder/canvas.tsx',
  'routes/ai-routes.tsx',
  'routes/org/org-sso-page.tsx',
  'routes/overview-page.tsx',
  'simulator/test-panel.tsx',
]);

describe('file size (REQ-795)', () => {
  it('REQ-795: a console source file stays under 700 lines unless it is listed as debt', () => {
    const long = files
      .filter((f) => !LONG_FILES.has(f.path) && f.text.split('\n').length > MAX_LINES)
      .map((f) => f.path);
    expect(long, 'split by concern (CODING_STANDARDS: one module, one concern)').toEqual([]);
  });

  it('REQ-795: the debt list only names files still over the cap', () => {
    for (const path of LONG_FILES) {
      const file = files.find((f) => f.path === path);
      expect(file?.text.split('\n').length ?? 0, path).toBeGreaterThan(MAX_LINES);
    }
  });
});

// Any constant named for a tone (TONE, TONES, OUTCOME_TONE, TONE_CLASS ...).
const TONE_MAP = /\bconst \w*TONES?\w*\s*[:=]/;

// These colour things that are not labels: metric and result text, sparklines, callout rules,
// status icon squares and the chaos result boxes.
const TONE_WAIVED = new Set([
  'components/audit-table.tsx',
  'components/run-callouts.tsx',
  'components/spark.tsx',
  'routes/ai-usage-page.tsx',
  'routes/overview-page.tsx',
  'routes/try/chaos-panel.tsx',
  'routes/workflow-tests-page.tsx',
]);

// Bare "No ... yet" paragraphs left to move to EmptyState compact with their screens' restyles.
const EMPTY_LINE_CEILING = 46;

describe('badges and meters (REQ-795)', () => {
  it('REQ-795: native meters live only in components/meter.tsx', () => {
    expect(copies(/<meter\b/, 'components/meter.tsx')).toEqual([]);
  });

  it('REQ-795: tone maps live only in components/badge.tsx', () => {
    const local = copies(TONE_MAP, 'components/badge.tsx').filter((path) => !TONE_WAIVED.has(path));
    expect(local).toEqual([]);
  });

  it('REQ-795: the tone waiver list only names files that still need it', () => {
    for (const path of TONE_WAIVED) {
      const file = files.find((f) => f.path === path);
      expect(file?.text ?? '', path).toMatch(TONE_MAP);
    }
  });
});

describe('in-panel empties (REQ-795)', () => {
  it('REQ-795: bare "No ..." paragraphs may only go down; new ones use EmptyState compact', () => {
    const count = files.reduce((n, f) => n + (f.text.match(/<p\b[^>]*>\s*No /g) ?? []).length, 0);
    expect(count, 'use <EmptyState compact title="...">').toBeLessThanOrEqual(EMPTY_LINE_CEILING);
  });
});
