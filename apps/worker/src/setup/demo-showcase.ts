import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * The showcases the demo overlay seeds with RELAY_SEED_DEMO=showcase (REQ-509 part two, D-1712), as
 * their templates define them. The demo's scripted model answers their ai steps from the same
 * templates' samples (D-1711), and the incident showcase's GitHub calls go to its mock (D-1713).
 */
const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const SHOWCASE_SEED_IDS = [
  'wf_refund_once',
  'wf_triage_guarded',
  'wf_incident_rollback',
] as const;

/**
 * Where the demo's mock GitHub answers (REQ-509 part three, D-1713): a network alias the demo
 * overlay gives the service that serves it, on the port it names. The incident showcase's
 * GitHub calls go there instead of api.github.com; nothing else in a definition changes.
 */
export const DEMO_GITHUB_URL = 'http://mock-github:9213';
const GITHUB_API = 'https://api.github.com';

/** Every `url` param of an http_request node moved from api.github.com to the demo's mock. */
function toDemoGithub(
  definition: Readonly<Record<string, unknown>>,
  githubUrl: string,
): Record<string, unknown> {
  const nodes = Array.isArray(definition['nodes']) ? definition['nodes'] : [];
  return {
    ...definition,
    nodes: nodes.map((node: unknown) => {
      if (!isRecord(node) || node['type'] !== 'http_request' || !isRecord(node['params']))
        return node;
      const url = node['params']['url'];
      if (typeof url !== 'string' || !url.startsWith(`${GITHUB_API}/`)) return node;
      return {
        ...node,
        params: { ...node['params'], url: githubUrl + url.slice(GITHUB_API.length) },
      };
    }),
  };
}

/**
 * Each showcase template's definition, in the pack's seed-file shape. A template keeps its
 * webhook secret redacted, so each seed gets a fresh random one: nobody knows it, and the trial
 * answers /hooks with 404 anyway (D-1457); visitors start runs through /demo.
 */
export function showcaseSeeds(
  templatesDir: URL,
  secret: () => string = () => `whsec_${randomBytes(24).toString('base64url')}`,
  githubUrl: string = DEMO_GITHUB_URL,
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
    const definition = toDemoGithub(manifest['definition'], githubUrl);
    const trigger = definition['trigger'];
    return isRecord(trigger) && trigger['type'] === 'webhook'
      ? { ...definition, trigger: { ...trigger, secret: secret() } }
      : definition;
  });
  return { workflows };
}
