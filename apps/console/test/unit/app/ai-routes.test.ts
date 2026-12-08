import { describe, expect, it } from 'vitest';
import type { EvalRun } from '@relay/contract';
import type { RouteChange, RouteStep, RouteVersion } from '../../../src/api/ai-settings.js';
import {
  checkDraft,
  describeCache,
  describeChanges,
  describeRequires,
  draftOf,
  emptyStep,
  gateProof,
  gateRuns,
  moveStep,
  refusedStep,
  requiresOf,
  requiresText,
  sortRoutes,
  stepDetail,
  type RouteDraft,
} from '../../../src/app/ai-routes.js';

const A = '6f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e';
const B = '7f1c2a40-0d5e-4c55-9b0e-1f2a3b4c5d6e';
const at = '2026-12-01T00:00:00.000Z';
const name = (id: string) => (id === A ? 'openai' : 'acme');

const step = (over: Partial<RouteStep> = {}): RouteStep => ({
  connectionId: A,
  model: 'gpt-a',
  timeoutMs: 30_000,
  fallback: true,
  ...over,
});

const version = (over: Partial<RouteVersion> = {}): RouteVersion => ({
  alias: 'fast',
  version: 1,
  steps: [step()],
  retired: false,
  createdAt: at,
  ...over,
});

function draft(name: string, steps: Partial<RouteDraft['steps'][number]>[]): RouteDraft {
  return { name, steps: steps.map((s) => ({ ...emptyStep(), ...s })) };
}

describe('REQ-415: route editor helpers', () => {
  it('REQ-415: builds the body to save, with the edited version, or 0 so a new route never replaces one', () => {
    const d = draft('eu-only', [
      { connectionId: A, model: 'gpt-a', timeoutSeconds: '2.5', fallback: true },
      { connectionId: B, model: 'm-1', timeoutSeconds: '120', fallback: false },
    ]);
    expect(checkDraft(d, null)).toEqual({
      ok: true,
      alias: 'eu-only',
      input: {
        steps: [
          { connectionId: A, model: 'gpt-a', timeoutMs: 2500, fallback: true },
          { connectionId: B, model: 'm-1', timeoutMs: 120_000, fallback: false },
        ],
        expectedVersion: 0,
      },
    });
    const edited = checkDraft(d, 4, new Set(['eu-only']));
    expect(edited.ok && edited.input.expectedVersion).toBe(4);
    expect(checkDraft(d, null, new Set(['eu-only']))).toEqual({
      ok: false,
      problem: {
        field: 'name',
        message: 'A route named eu-only already exists. Edit or bring it back instead.',
      },
    });
  });

  it('REQ-415: refuses a bad name, a missing choice, a timeout out of range and a repeated step', () => {
    const ok = { connectionId: A, model: 'gpt-a', timeoutSeconds: '30' };
    for (const bad of ['', 'Fast', '1fast', 'fast_lane', `f${'a'.repeat(40)}`]) {
      expect(checkDraft(draft(bad, [ok]), null)).toMatchObject({
        ok: false,
        problem: { field: 'name' },
      });
    }
    expect(checkDraft(draft('fast', []), null)).toMatchObject({
      ok: false,
      problem: { field: 'steps', message: 'A route has 1 to 8 steps.' },
    });
    expect(
      checkDraft(
        draft(
          'fast',
          Array.from({ length: 9 }, () => ok),
        ),
        null,
      ),
    ).toMatchObject({
      ok: false,
      problem: { field: 'steps' },
    });
    expect(checkDraft(draft('fast', [ok, { ...ok, connectionId: '' }]), null)).toEqual({
      ok: false,
      problem: {
        field: 'step',
        index: 1,
        part: 'connection',
        message: 'Step 2: choose a connection.',
      },
    });
    expect(checkDraft(draft('fast', [{ ...ok, model: '' }]), null)).toEqual({
      ok: false,
      problem: { field: 'step', index: 0, part: 'model', message: 'Step 1: choose a model.' },
    });
    for (const t of ['0.5', '121', '', 'ten', '1e2', '-3', '2.0001']) {
      expect(checkDraft(draft('fast', [{ ...ok, timeoutSeconds: t }]), null)).toEqual({
        ok: false,
        problem: {
          field: 'step',
          index: 0,
          part: 'timeout',
          message: 'Step 1: the timeout is 1 to 120 seconds.',
        },
      });
    }
    expect(checkDraft(draft('fast', [ok, ok]), null)).toEqual({
      ok: false,
      problem: {
        field: 'step',
        index: 1,
        part: 'model',
        message: 'Step 2: that connection and model are already a step.',
      },
    });
  });

  it('REQ-415: edits a saved version as text, and brings a retired route back from one empty step', () => {
    const d = draftOf(version({ steps: [step({ timeoutMs: 1500, fallback: false })] }));
    expect(d.name).toBe('fast');
    expect(d.steps).toMatchObject([
      { connectionId: A, model: 'gpt-a', timeoutSeconds: '1.5', fallback: false },
    ]);
    const back = draftOf(version({ steps: [], retired: true, version: 3 }));
    expect(back.steps).toHaveLength(1);
    expect(back.steps[0]).toMatchObject({ connectionId: '', model: '', timeoutSeconds: '30' });
    expect(draftOf(null)).toMatchObject({ name: '', steps: [{ connectionId: '' }] });
    expect(new Set([...d.steps, ...back.steps].map((s) => s.key)).size).toBe(2);
  });

  it('REQ-415: moves a step one place and leaves the ends where they are', () => {
    const steps = draft('fast', [{ model: 'a' }, { model: 'b' }, { model: 'c' }]).steps;
    expect(moveStep(steps, 0, 1).map((s) => s.model)).toEqual(['b', 'a', 'c']);
    expect(moveStep(steps, 2, -1).map((s) => s.model)).toEqual(['a', 'c', 'b']);
    expect(moveStep(steps, 0, -1).map((s) => s.model)).toEqual(['a', 'b', 'c']);
    expect(moveStep(steps, 2, 1).map((s) => s.model)).toEqual(['a', 'b', 'c']);
    expect(steps.map((s) => s.model)).toEqual(['a', 'b', 'c']);
  });

  it('REQ-415: finds the step and control an api refusal names, and nothing for other messages', () => {
    // The api's three wordings (apps/api ai-route-service STEP_MESSAGES).
    expect(refusedStep('Step 2 names a model without structured output')).toEqual({
      index: 1,
      part: 'model',
    });
    expect(refusedStep("Step 1 names a model outside the connection's catalog")).toEqual({
      index: 0,
      part: 'model',
    });
    expect(refusedStep('Step 8 names a connection this workspace does not have')).toEqual({
      index: 7,
      part: 'connection',
    });
    expect(refusedStep('Step 3 is wrong somehow')).toEqual({ index: 2, part: null });
    expect(refusedStep('Step 9 x')).toBeNull();
    expect(refusedStep('Step 0 x')).toBeNull();
    expect(refusedStep('The route changed since that version')).toBeNull();
  });

  it('REQ-415: describes a save as one line per step change', () => {
    const fresh: RouteChange = {
      route: version({ steps: [step(), step({ connectionId: B, model: 'm-1' })] }),
      previousVersion: null,
      changes: [],
    };
    expect(describeChanges(fresh, name)).toEqual(['New route with 2 steps.']);
    expect(describeChanges({ ...fresh, route: version({ steps: [step()] }) }, name)).toEqual([
      'New route with 1 step.',
    ]);
    const edit: RouteChange = {
      route: version({ version: 2 }),
      previousVersion: 1,
      changes: [
        { kind: 'added', index: 1, step: step({ connectionId: B, model: 'm-1' }) },
        { kind: 'removed', index: 0, step: step({ model: 'gpt-b' }) },
        {
          kind: 'changed',
          index: 0,
          from: step(),
          to: step({ timeoutMs: 5000, fallback: false }),
        },
        { kind: 'moved', from: 2, to: 0, step: step({ model: 'gpt-c' }) },
      ],
    };
    expect(describeChanges(edit, name)).toEqual([
      'Added step 2: acme · m-1.',
      'Removed openai · gpt-b.',
      'Step 1, openai · gpt-a: 30 s, then the next step became 5 s, then the call fails.',
      'Moved openai · gpt-c from step 3 to 1.',
    ]);
    expect(describeChanges({ ...edit, changes: [] }, name)).toEqual(['No step changed.']);
    expect(
      describeChanges(
        { route: version({ steps: [], retired: true }), previousVersion: 1, changes: [] },
        name,
      ),
    ).toEqual(['Retired: calls naming this route are refused.']);
    expect(stepDetail(step({ timeoutMs: 120_000 }))).toBe('120 s, then the next step');
  });

  it("REQ-420: an edit keeps the route's data requirements in the body it saves", () => {
    const requires = { region: 'eu', zeroRetention: true } as const;
    const d = draftOf(version({ requires }));
    expect(d.requires).toEqual(requires);
    const checked = checkDraft(d, 1);
    expect(checked.ok && checked.input.requires).toEqual(requires);
    const plain = checkDraft(draftOf(version({})), 1);
    expect(plain.ok && 'requires' in plain.input).toBe(false);
  });

  it('REQ-422: an edit keeps the cache opt-in, sends it only when on, and a change gets its own line', () => {
    const d = draftOf(version({ cache: true }));
    expect(d.cache).toBe(true);
    const on = checkDraft(d, 1);
    expect(on.ok && on.input.cache).toBe(true);
    const off = checkDraft({ ...d, cache: false }, 1);
    expect(off.ok && 'cache' in off.input).toBe(false);
    expect(describeCache(false, true)).toBe('Cache: now answers repeat calls.');
    expect(describeCache(true, false)).toBe('Cache: turned off.');
    expect(describeCache(true, true)).toBeNull();
  });

  it('REQ-415: lists live routes by name before retired ones', () => {
    const sorted = sortRoutes([
      version({ alias: 'zeta' }),
      version({ alias: 'alpha', retired: true, steps: [] }),
      version({ alias: 'beta' }),
    ]);
    expect(sorted.map((r) => r.alias)).toEqual(['beta', 'zeta', 'alpha']);
  });
});

describe('REQ-501: route gate helpers', () => {
  const run = (id: string, over: Partial<EvalRun>): EvalRun => ({
    id,
    suite: 'triage',
    suite_version: 1,
    model: null,
    state: 'succeeded',
    cases_total: 1,
    error: null,
    created_by: null,
    created_at: at,
    started_at: at,
    finished_at: at,
    scheduled_for: null,
    route: 'fast',
    route_version: 2,
    ...over,
  });

  it('REQ-501: splits finished pinned runs into the replaced version and the rest', () => {
    const runs = [
      run('a', {}),
      run('b', { route: 'fast-next', route_version: 1 }),
      run('c', { route_version: 1 }),
      run('d', { state: 'failed' }),
      run('e', { route: null, route_version: null }),
    ];
    const { base, head } = gateRuns(runs, 'fast', 2);
    expect(base.map((r) => r.id)).toEqual(['a']);
    expect(head.map((r) => r.id)).toEqual(['b', 'c']);
  });

  it('REQ-501: a reason is trimmed and held to 1 to 500 characters', () => {
    expect(gateProof({ mode: 'override', reason: ' \n ' })).toEqual({
      ok: false,
      message: 'Say why this change skips its eval gate.',
    });
    expect(gateProof({ mode: 'override', reason: 'x'.repeat(501) })).toEqual({
      ok: false,
      message: 'Keep the reason to 500 characters.',
    });
    expect(gateProof({ mode: 'override', reason: ` ${'x'.repeat(500)} ` })).toEqual({
      ok: true,
      proof: { override: { reason: 'x'.repeat(500) } },
    });
  });

  it('REQ-501: evidence needs both runs, the replaced version first', () => {
    expect(gateProof({ mode: 'evidence', base: '', head: 'h' })).toMatchObject({ ok: false });
    expect(gateProof({ mode: 'evidence', base: 'b', head: '' })).toEqual({
      ok: false,
      message: 'Choose a run on the new steps.',
    });
    expect(gateProof({ mode: 'evidence', base: 'b', head: 'h' })).toEqual({
      ok: true,
      proof: { evidence: { base_run: 'b', head_run: 'h' } },
    });
  });
});

describe('REQ-420: route data requirement helpers', () => {
  it('REQ-420: the form controls become the stored rule, and no rule is stored as none', () => {
    expect(requiresOf('', false)).toBeUndefined();
    expect(requiresOf('eu', false)).toEqual({ region: 'eu' });
    expect(requiresOf('', true)).toEqual({ zeroRetention: true });
    expect(requiresOf('us', true)).toEqual({ region: 'us', zeroRetention: true });
    expect(requiresText(undefined)).toBe('None');
    expect(requiresText({ region: 'eu', zeroRetention: true })).toBe('EU only, no data retention');
    expect(describeRequires({ region: 'eu' }, { region: 'eu' })).toBeNull();
    expect(describeRequires(undefined, { region: 'us' })).toBe(
      'Data requirements: None became US only.',
    );
  });

  it("REQ-420: puts the gateway's data-requirement refusal on that step's connection", () => {
    expect(
      refusedStep("Step 2 names a connection that doesn't meet the route's data requirements"),
    ).toEqual({ index: 1, part: 'connection' });
  });

  it("REQ-420: checks each step's connection against the rule, leaving unreported ones to the gateway", () => {
    const d = { ...draft('eu-only', [{ connectionId: A, model: 'gpt-a', timeoutSeconds: '30' }]) };
    const eu = { region: 'eu', zeroRetention: false, dataCollection: null } as const;
    const withRule = (requires: RouteDraft['requires']) => ({ ...d, requires });
    expect(checkDraft(withRule({ region: 'eu' }), null, new Set(), () => eu).ok).toBe(true);
    expect(checkDraft(withRule({ region: 'us' }), null, new Set(), () => eu)).toEqual({
      ok: false,
      problem: {
        field: 'step',
        index: 0,
        part: 'connection',
        message: "Step 1: the route is US only, and this connection isn't marked US.",
      },
    });
    expect(checkDraft(withRule({ zeroRetention: true }), null, new Set(), () => eu)).toMatchObject({
      ok: false,
      problem: { index: 0, part: 'connection' },
    });
    expect(checkDraft(withRule({ region: 'us' }), null, new Set(), () => undefined).ok).toBe(true);
    // A removed provider reports no region and no retention, so it meets no requirement.
    const gone = { region: null, zeroRetention: false, dataCollection: null };
    expect(checkDraft(withRule({ region: 'eu' }), null, new Set(), () => gone).ok).toBe(false);
  });
});
