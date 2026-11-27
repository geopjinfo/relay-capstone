import axe from 'axe-core';

/**
 * Axe over a rendered page (REQ-084). jsdom does no layout, so contrast stays a manual check
 * (SAD 5.6); every other rule runs.
 */
export async function axeViolations(root: Element): Promise<string[]> {
  const result = await axe.run(root, { rules: { 'color-contrast': { enabled: false } } });
  // "Incomplete" is axe saying it couldn't decide; treat it as a failure so nothing slips by.
  return [...result.violations, ...result.incomplete].map(
    (v) => `${v.id}: ${v.help} (${String(v.nodes.length)})`,
  );
}
