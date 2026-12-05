import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FLAG_REGISTRY, type FlagsResponse } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { INTEGRATIONS, integrationStatus } from '../../../src/app/integrations.js';
import { isAdminSection } from '../../../src/app/settings.js';
import { claimProblems } from '../../../src/copy/copy.js';

const RUNBOOK = fileURLToPath(new URL('../../../../../docs/RUNBOOK.md', import.meta.url));

function boot(
  profile: FlagsResponse['profile'],
  on: readonly string[],
  graded: 'settable' | 'forced_off' = 'forced_off',
): FlagsResponse {
  return {
    profile,
    flags: FLAG_REGISTRY.map(({ name, description }) => ({
      name,
      value: on.includes(name),
      source: 'env',
      graded,
      description,
    })),
  };
}

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens. */
function anchors(markdown: string): Set<string> {
  const seen = new Set<string>();
  let fenced = false;
  for (const line of markdown.split('\n')) {
    // A `#` line inside a code block is a comment, not a heading.
    if (line.startsWith('```')) fenced = !fenced;
    if (fenced) continue;
    const heading = /^#{1,6} (.+)$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const slug = heading
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, '')
      .replace(/ /g, '-');
    let unique = slug;
    for (let n = 1; seen.has(unique); n += 1) unique = `${slug}-${String(n)}`;
    seen.add(unique);
  }
  return seen;
}

describe('integrations catalog', () => {
  it('REQ-476: every entry has a unique id, a known Admin page and a runbook section that exists', () => {
    const ids = INTEGRATIONS.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    const sections = anchors(readFileSync(RUNBOOK, 'utf8'));
    for (const { admin, docs } of INTEGRATIONS) {
      if (admin !== null) expect(isAdminSection(admin)).toBe(true);
      const [page, anchor] = docs.split('#');
      expect(page).toBe('https://github.com/geopjinfo/relay-capstone/blob/main/docs/RUNBOOK.md');
      expect(sections, docs).toContain(anchor);
    }
  });

  it('REQ-476: the plain copy reads as whole sentences and passes the voice check', () => {
    for (const { summary, needs } of INTEGRATIONS) {
      for (const text of [summary, needs]) {
        expect(text).toMatch(/^[A-Z].*\.$/);
        expect(claimProblems(text)).toEqual([]);
      }
    }
  });

  it('REQ-476: an entry is ready only when every flag it names is on', () => {
    const outbound = { flags: ['RELAY_WEBHOOKS', 'RELAY_SECRETS'] } as const;
    expect(
      integrationStatus(outbound, boot('production', ['RELAY_WEBHOOKS', 'RELAY_SECRETS'])),
    ).toEqual({
      state: 'ready',
    });
    expect(integrationStatus(outbound, boot('production', ['RELAY_WEBHOOKS']))).toEqual({
      state: 'off',
      missing: ['RELAY_SECRETS'],
    });
    expect(integrationStatus(outbound, boot('production', []))).toEqual({
      state: 'off',
      missing: ['RELAY_WEBHOOKS', 'RELAY_SECRETS'],
    });
  });

  it('REQ-476: connections need the secrets store as well as their own flag', () => {
    const connections = INTEGRATIONS.find(({ id }) => id === 'connections');
    expect(connections?.flags).toEqual(['RELAY_CONNECTIONS', 'RELAY_SECRETS']);
    if (connections === undefined) return;
    expect(integrationStatus(connections, boot('production', ['RELAY_CONNECTIONS']))).toEqual({
      state: 'off',
      missing: ['RELAY_SECRETS'],
    });
  });

  it('REQ-476: a flag the api does not report counts as off', () => {
    const empty: FlagsResponse = { profile: 'production', flags: [] };
    expect(integrationStatus({ flags: ['RELAY_SCHEDULES'] }, empty)).toEqual({
      state: 'off',
      missing: ['RELAY_SCHEDULES'],
    });
  });

  it('REQ-476: graded shows production-only entries as not in this deployment, and flagless ones as ready', () => {
    const graded = boot('graded', []);
    for (const integration of INTEGRATIONS) {
      expect(integrationStatus(integration, graded)).toEqual(
        integration.flags.length === 0 ? { state: 'ready' } : { state: 'not_in_profile' },
      );
    }
    // A flag graded may set still reads as off there, so the page can say how to turn it on.
    expect(
      integrationStatus({ flags: ['RELAY_SCHEDULES'] }, boot('graded', [], 'settable')),
    ).toEqual({ state: 'off', missing: ['RELAY_SCHEDULES'] });
    // Graded leaves reportInGraded:false flags out of /ops/flags entirely.
    expect(
      integrationStatus({ flags: ['RELAY_CONNECTIONS'] }, { profile: 'graded', flags: [] }),
    ).toEqual({ state: 'not_in_profile' });
  });

  it('REQ-476: every production flag an entry names is a registered flag', () => {
    const names = new Set(FLAG_REGISTRY.map(({ name }) => name));
    for (const { flags } of INTEGRATIONS) for (const flag of flags) expect(names).toContain(flag);
  });
});
