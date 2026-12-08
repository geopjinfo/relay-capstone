import { readFileSync } from 'node:fs';
import { loadCatalog, parseDefinition, type WorkflowDefinition } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import {
  adminFindings,
  definitionFindings,
  demoTokenFinding,
  keyFindings,
  secretFindings,
  sortFindings,
  type PostureFinding,
} from '../../../src/services/security-posture.js';

const read = (file: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../../../pack/data/${file}`, import.meta.url), 'utf8'));
const catalog = loadCatalog(read('node_catalog.json'));

function definition(raw: unknown): WorkflowDefinition {
  const parsed = parseDefinition(raw);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

const seedFile = read('seed_workflows.json');
const seedList =
  typeof seedFile === 'object' && seedFile !== null && 'workflows' in seedFile
    ? seedFile.workflows
    : [];
const seeds = (Array.isArray(seedList) ? seedList : []).map(definition);
const seed = (id: string) => {
  const found = seeds.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no seed ${id}`);
  return found;
};

const base = {
  id: 'wf_posture',
  name: 'Posture',
  limits: { max_steps: 10 },
  entry: 'pay',
};

const ALL = { aiInputGuard: true, signing: true };
const at = new Date('2026-12-08T00:00:00Z');
const daysAgo = (n: number) => new Date(at.getTime() - n * 86_400_000);

describe('security posture rules (REQ-600)', () => {
  it('REQ-600: the triage seed warns of an unguarded AI step and an unsigned webhook, and no approval gap', () => {
    const found = definitionFindings(
      { id: 'wf_support_triage', version: 3, definition: seed('wf_support_triage') },
      catalog,
      ALL,
    );
    expect(found.map((f) => [f.code, f.path, f.severity])).toEqual([
      ['ai_input_unguarded', 'nodes.0', 'medium'],
      ['webhook_unsigned', 'trigger', 'medium'],
    ]);
    for (const f of found) {
      expect(f).toMatchObject({
        targetType: 'workflow',
        targetId: 'wf_support_triage',
        version: 3,
        fix: '#/workflows/wf_support_triage/builder',
      });
    }
  });

  it('REQ-600: manual seeds with every side effect covered raise nothing', () => {
    for (const id of ['wf_slow_fulfillment', 'wf_runaway'])
      expect(definitionFindings({ id, version: 1, definition: seed(id) }, catalog, ALL)).toEqual(
        [],
      );
  });

  it('REQ-600: a side effect no approval covers is a high warning at its node', () => {
    const def = definition({
      ...base,
      trigger: { type: 'manual' },
      nodes: [{ id: 'pay', type: 'order_action', params: { action: 'refund', order_id: 'o1' } }],
    });
    const found = definitionFindings(
      { id: 'wf_posture', version: 1, definition: def },
      catalog,
      ALL,
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      code: 'approval_path_missing',
      severity: 'high',
      path: 'nodes.0',
    });
  });

  it('REQ-600: a second side effect after one approval is approval_already_used, sorted by node index', () => {
    const nodes = [
      { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
      {
        id: 'pay',
        type: 'order_action',
        params: { action: 'refund', order_id: 'o1' },
        next: 'wait0',
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        id: `wait${String(i)}`,
        type: 'delay',
        params: { seconds: 1 },
        next: i === 8 ? 'again' : `wait${String(i + 1)}`,
      })),
      { id: 'again', type: 'order_action', params: { action: 'refund', order_id: 'o2' } },
    ];
    const def = definition({ ...base, entry: 'gate', trigger: { type: 'manual' }, nodes });
    const found = sortFindings(
      definitionFindings({ id: 'wf_posture', version: 2, definition: def }, catalog, ALL),
    );
    expect(found.map((f) => [f.code, f.path])).toEqual([['approval_already_used', 'nodes.11']]);
    const at2 = (path: string): PostureFinding => ({
      code: 'approval_path_missing',
      severity: 'high',
      targetType: 'workflow',
      targetId: 'wf',
      version: 1,
      path,
      message: 'm',
      fix: '#/x',
    });
    const byIndex = sortFindings([at2('nodes.10'), at2('nodes.2')]);
    expect(byIndex.map((f) => f.path)).toEqual(['nodes.2', 'nodes.10']);
  });

  it('REQ-600: with the guard flag or the secrets store off, the fix is the Features page', () => {
    const found = definitionFindings(
      { id: 'wf_support_triage', version: 1, definition: seed('wf_support_triage') },
      catalog,
      { aiInputGuard: false, signing: false },
    );
    expect(found.map((f) => [f.code, f.fix])).toEqual([
      ['ai_input_unguarded', '#/settings/admin/features'],
      ['webhook_unsigned', '#/settings/admin/features'],
    ]);
  });

  it('REQ-600: a workflow input guard, a signed webhook or a literal prompt clears those warnings', () => {
    const triage = seed('wf_support_triage');
    const guarded = definition({
      ...triage,
      guards: { ai_input: 'record' },
      trigger: { ...triage.trigger, signing_secret: 'triage_hook' },
    });
    expect(definitionFindings({ id: 'g', version: 1, definition: guarded }, catalog, ALL)).toEqual(
      [],
    );
    const literal = definition({
      ...base,
      entry: 'ask',
      trigger: { type: 'manual' },
      nodes: [
        {
          id: 'ask',
          type: 'ai',
          params: {
            prompt: 'Say hello',
            output_schema: { type: 'object', properties: { a: { type: 'string' } } },
          },
        },
      ],
    });
    expect(
      definitionFindings({ id: 'l', version: 1, definition: literal }, catalog, ALL).map(
        (f) => f.code,
      ),
    ).not.toContain('ai_input_unguarded');
  });

  it('REQ-600: API keys unused for 90 days, or over a year old with no expiry, are low warnings', () => {
    const key = (id: string, created: number, used: number | null, more = {}) => ({
      id,
      name: id,
      createdAt: daysAgo(created),
      expiresAt: null,
      revokedAt: null,
      lastUsedAt: used === null ? null : daysAgo(used),
      ...more,
    });
    const found = keyFindings(
      [
        key('fresh', 10, 1),
        key('idle', 100, 91),
        key('never', 91, null),
        key('young_never', 89, null),
        key('old', 400, 1),
        key('old_expiring', 400, 1, { expiresAt: daysAgo(-10) }),
        key('revoked', 400, 300, { revokedAt: daysAgo(5) }),
        key('expired', 400, 300, { expiresAt: daysAgo(1) }),
      ],
      at,
    );
    expect(found.map((f) => [f.code, f.targetId, f.severity])).toEqual([
      ['api_key_unused', 'idle', 'low'],
      ['api_key_unused', 'never', 'low'],
      ['api_key_old', 'old', 'low'],
    ]);
  });

  it('REQ-600: a secret never rotated in 180 days warns; rotated, young or fully revoked ones do not', () => {
    const found = secretFindings(
      [
        { name: 'stale', currentVersion: 1, versions: 1, updatedAt: daysAgo(181) },
        { name: 'young', currentVersion: 1, versions: 1, updatedAt: daysAgo(179) },
        { name: 'rotated', currentVersion: 2, versions: 2, updatedAt: daysAgo(400) },
        { name: 'revoked', currentVersion: null, versions: 1, updatedAt: daysAgo(400) },
      ],
      at,
    );
    expect(found.map((f) => [f.targetId, f.fix])).toEqual([['stale', '#/settings/admin/secrets']]);
  });

  it('REQ-600: the list sorts most severe first and is the same for the same input', () => {
    const list = [
      ...secretFindings(
        [{ name: 's', currentVersion: 1, versions: 1, updatedAt: daysAgo(400) }],
        at,
      ),
      ...adminFindings([{ user_id: 'u1', email: 'a@example.com', role: 'admin' }]),
      demoTokenFinding(),
    ];
    const sorted = sortFindings(list);
    expect(sorted.map((f) => f.code)).toEqual([
      'demo_token_accepted',
      'admin_without_mfa',
      'secret_never_rotated',
    ]);
    expect(sortFindings([...list].reverse())).toEqual(sorted);
  });
});
