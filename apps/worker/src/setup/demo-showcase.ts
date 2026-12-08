import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * The showcases the demo overlay seeds with RELAY_SEED_DEMO=showcase (REQ-509 part two, D-1712), as
 * their templates define them. The demo's scripted model answers their ai steps from the same
 * templates' samples (D-1711). The incident showcase joins once the demo has a mock GitHub.
 */
export const SHOWCASE_SEED_IDS = ['wf_refund_once', 'wf_triage_guarded'] as const;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Each showcase template's definition, in the pack's seed-file shape. A template keeps its
 * webhook secret redacted, so each seed gets a fresh random one: nobody knows it, and the trial
 * answers /hooks with 404 anyway (D-1457); visitors start runs through /demo.
 */
export function showcaseSeeds(
  templatesDir: URL,
  secret: () => string = () => `whsec_${randomBytes(24).toString('base64url')}`,
): { readonly workflows: readonly unknown[] } {
  const workflows = SHOWCASE_SEED_IDS.map((id) => {
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(new URL(`${id}/manifest.json`, templatesDir), 'utf8'));
    } catch (cause) {
      // Name the showcase: a missing templates/ in the image fails migrate, and this is the line.
      throw new Error(`template ${id}: cannot read its manifest.json`, { cause });
    }
    if (!isRecord(manifest) || !isRecord(manifest['definition']))
      throw new Error(`template ${id} has no definition`);
    const definition = manifest['definition'];
    const trigger = definition['trigger'];
    return isRecord(trigger) && trigger['type'] === 'webhook'
      ? { ...definition, trigger: { ...trigger, secret: secret() } }
      : definition;
  });
  return { workflows };
}
