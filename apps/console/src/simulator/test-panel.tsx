import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import type { SimulateRequest, SimulationEvent, WorkflowDefinition } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { hrefFor } from '../app/router.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { draftChanges } from '../builder/draft-changes.js';
import { PlaybackBar, usePlayTimer } from '../components/playback-bar.js';
import { useCatalog } from '../hooks/use-catalog.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import {
  liveSimulationEnabled,
  sampleCaptureEnabled,
  useBootFlags,
  useProfile,
} from '../hooks/use-profile.js';
import { CaptureSample } from './capture-sample.js';
import {
  aiSteps,
  approvalSteps,
  buildRequest,
  describeEvent,
  emptySettings,
  pinnableOutput,
  SIMULATION_NOTICE,
  type AiSetting,
  type TestMode,
  type TestSettings,
} from './simulation.js';
import { caseFromRun, sendingNodes, TEST_CASE_NAME } from './test-case-draft.js';
import { useStoredTestData, useTestCalls } from './use-test-data.js';
import { FIELD_CODE } from '../components/field.js';

const SMALL = 'px-2! py-0.5! text-xs';
const NO_AI: AiSetting = { custom: false, answerText: '{}', malformedOnce: false };

export interface SimulationResult {
  readonly events: readonly SimulationEvent[];
  /** The draft it ran, so an edit afterwards marks it out of date. */
  readonly definition: WorkflowDefinition;
  /** How many events the canvas shows: playback steps through them. */
  readonly shown: number;
  /**
   * The request behind it, so a test case saves exactly what ran; null when a case can't repeat
   * it. Kept with the result, not the panel, so the save form outlasts a remount.
   */
  readonly request: SimulateRequest | null;
}

/** "category: refund_request, complaint or question", from the step's output schema enums. */
function enumHints(node: WorkflowDefinition['nodes'][number]): string[] {
  const schema: unknown = node.params?.output_schema;
  if (typeof schema !== 'object' || schema === null || !('properties' in schema)) return [];
  const props: unknown = schema.properties;
  if (typeof props !== 'object' || props === null) return [];
  const hints: string[] = [];
  const entries: [string, unknown][] = Object.entries(props);
  for (const [key, value] of entries) {
    if (typeof value !== 'object' || value === null || !('enum' in value)) continue;
    const options: unknown = value.enum;
    if (!Array.isArray(options) || options.length === 0) continue;
    const words = options.map((o) => JSON.stringify(o));
    const last = words.pop() ?? '';
    hints.push(`${key}: ${words.length === 0 ? last : `${words.join(', ')} or ${last}`}`);
  }
  return hints;
}

function AiChoice(props: {
  node: WorkflowDefinition['nodes'][number];
  value: AiSetting;
  onChange: (next: AiSetting) => void;
}): JSX.Element {
  const { node, value, onChange } = props;
  const answerId = useId();
  const hints = enumHints(node);
  return (
    <fieldset className="m-0 grid gap-1 border-0 p-0">
      <legend className="mb-1 text-sm font-medium">{`AI step ${node.id}`}</legend>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={`ai-${node.id}`}
          checked={!value.custom}
          onChange={() => {
            onChange({ ...value, custom: false });
          }}
        />
        Answer built from its output schema
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={`ai-${node.id}`}
          checked={value.custom}
          onChange={() => {
            onChange({ ...value, custom: true });
          }}
        />
        My own answer
      </label>
      {value.custom && (
        <label htmlFor={answerId} className="grid gap-1 text-sm">
          {`${node.id}'s answer (JSON)`}
          <textarea
            id={answerId}
            rows={3}
            value={value.answerText}
            onChange={(e) => {
              onChange({ ...value, answerText: e.target.value });
            }}
            className={FIELD_CODE}
          />
        </label>
      )}
      {value.custom && hints.length > 0 && (
        <p className="m-0 text-xs text-fg-muted">{`Allowed values: ${hints.join('; ')}.`}</p>
      )}
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={value.malformedOnce}
          onChange={(e) => {
            onChange({ ...value, malformedOnce: e.target.checked });
          }}
        />
        {"First answer isn't JSON (tries the step's one repair)"}
      </label>
    </fieldset>
  );
}

/**
 * The builder's Simulation panel (REQ-335): runs the draft on `POST /sandbox/simulate` with a
 * trigger body, simulated approvals and AI answers, the whole way, up to the selected step, or
 * for that step alone. Every result is worded as what would happen.
 */
export function TestPanel(props: {
  definition: WorkflowDefinition;
  /** The definition as the server holds it: saved test cases run against that one (REQ-337). */
  saved?: WorkflowDefinition;
  /** Saved samples and pins need it; without one they stay on this page. */
  workflowId?: string;
  /** The one selected step, if exactly one is. */
  selected: string | null;
  result: SimulationResult | null;
  onResult: (result: SimulationResult | null) => void;
  /** A run up to a step asked for elsewhere, such as the code editor's "Run with sample"; a new `n` runs again. */
  ask?: { readonly node: string; readonly n: number } | null;
  onBusyChange?: (busy: boolean) => void;
  /** Whether an asked-for run put a result on screen. */
  onAskSettled?: (ok: boolean) => void;
}): JSX.Element {
  const { definition, selected, result, onResult } = props;
  const calls = useTestCalls();
  const [settings, setSettings] = useState<TestSettings>(emptySettings);
  const profile = useProfile();
  const storeId = profile === 'production' ? (props.workflowId ?? null) : null;
  const stored = useStoredTestData(storeId);
  const boot = useBootFlags();
  const captureOn = sampleCaptureEnabled(boot);
  // The api lets editors, admins and owners on a signed-in session run AI steps on the real model.
  const role = useWorkspaceRole();
  const liveOffered =
    liveSimulationEnabled(boot) && (role === 'editor' || role === 'admin' || role === 'owner');
  // Off on every page load: each live run costs money, so it is opted into, never remembered.
  const [realModel, setRealModel] = useState(false);
  const realModelId = useId();
  const titleId = useId();
  const pinsTitleId = useId();
  const resultTitleId = useId();
  // Pins write through once the store has answered once; a later failed refresh keeps its last
  // good data, so writes (an unpin included) keep going. Until then they're page state.
  const storedPins = stored.query.data?.pins;
  const pinStore = storedPins === undefined ? null : storeId;
  // The page's own pin changes laid over the saved ones (null is an unpin). An entry goes once a
  // good read has the saved pins agreeing with it, so until then a failed write still shows.
  const [edits, setEdits] = useState<Readonly<Record<string, Record<string, unknown> | null>>>({});
  const pins = useMemo(() => {
    const all: Record<string, Record<string, unknown>> = { ...storedPins };
    for (const [node, data] of Object.entries(edits)) {
      if (data === null) Reflect.deleteProperty(all, node);
      else all[node] = data;
    }
    return all;
  }, [storedPins, edits]);
  // Changes whose write hasn't succeeded: tried again after every good read.
  const unsynced = useRef(new Map<string, Record<string, unknown> | null>());
  // Changes written but not yet seen in a good read.
  const written = useRef(new Map<string, Record<string, unknown> | null>());
  const [playing, setPlaying] = useState(false);
  // A pressed button that goes away (Clear, Pin, Unpin) hands focus to a heading that stays.
  const titleRef = useRef<HTMLHeadingElement>(null);
  const pinsRef = useRef<HTMLHeadingElement>(null);
  const [focusTo, setFocusTo] = useState<{ target: 'title' | 'pins'; n: number } | null>(null);
  useEffect(() => {
    if (focusTo === null) return;
    (focusTo.target === 'pins' ? (pinsRef.current ?? titleRef.current) : titleRef.current)?.focus();
  }, [focusTo]);
  const focusOn = (target: 'title' | 'pins'): void => {
    setFocusTo((f) => ({ target, n: (f?.n ?? 0) + 1 }));
  };
  const [saving, setSaving] = useState(false);
  // Each save adds a new element to the live region, so every save is announced, not just the first.
  const [savedCount, setSavedCount] = useState(0);
  const [sampleName, setSampleName] = useState('');
  const [personal, setPersonal] = useState(true);
  const sampleId = useId();
  const nameId = useId();
  const [caseName, setCaseName] = useState('');
  const [savingCase, setSavingCase] = useState(false);
  const [savedCase, setSavedCase] = useState<string | null>(null);
  const caseNameId = useId();
  const catalog = useCatalog();
  const [busy, setBusy] = useState(false);
  // Whether the result on screen came from the real model, so its status says so.
  const [liveResult, setLiveResult] = useState(false);
  const [problem, setProblem] = useState<{ error: unknown } | { message: string } | null>(null);
  const triggerId = useId();
  const pending = useRef<AbortController | null>(null);
  // Aborted when the panel goes away, so saves and reads in flight don't outlive it.
  const life = useRef<AbortController | null>(null);
  useEffect(() => {
    const own = new AbortController();
    life.current = own;
    return () => {
      own.abort();
      pending.current?.abort();
    };
  }, []);

  /** True once a result is on screen; false when the run didn't start or failed. */
  const run = async (mode: TestMode): Promise<boolean> => {
    if (busy) return false;
    const built = buildRequest(definition, { ...settings, pins }, mode);
    const live = realModel && liveOffered && aiSteps(definition).length > 0;
    if (!built.ok) {
      setProblem({ message: built.message });
      return false;
    }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setProblem(null);
    // A note about an earlier save would read as if it described this run.
    setSavedCount(0);
    try {
      const events = live
        ? await calls.simulateLive(built.body, controller.signal)
        : await calls.simulate(built.body, controller.signal);
      setPlaying(false);
      setLiveResult(live);
      // A one-step run replays the last result, and a live run's answers came from the model,
      // not the body's AI settings, so neither is a run a test case can repeat.
      const request = mode.kind === 'step' || live ? null : built.body;
      setSavedCase(null);
      onResult({ events, definition, shown: events.length, request });
      return true;
    } catch (error) {
      if (!controller.signal.aborted) setProblem({ error });
      return false;
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const { ask, onBusyChange, onAskSettled } = props;
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  // Each ask runs once, with the panel's own trigger body and settings, like its own buttons.
  const latestRun = useRef(run);
  const latestSettled = useRef(onAskSettled);
  useEffect(() => {
    latestRun.current = run;
    latestSettled.current = onAskSettled;
  });
  // The last ask handled, so a remount with the same ask doesn't run it twice.
  const handled = useRef<number | null>(null);
  useEffect(() => {
    if (ask == null || handled.current === ask.n) return;
    handled.current = ask.n;
    void latestRun.current({ kind: 'up_to', node: ask.node }).then((ok) => {
      latestSettled.current?.(ok);
    });
  }, [ask]);
  const needStep = (go: (node: string) => TestMode): void => {
    if (selected === null) {
      setProblem({ message: 'Select one step on the canvas first.' });
      return;
    }
    void run(go(selected));
  };

  // Failures land in the panel's alert; the action that failed says what it was.
  const attempt = async (what: () => Promise<void>): Promise<void> => {
    setProblem(null);
    try {
      await what();
    } catch (error) {
      if (life.current?.signal.aborted !== true) setProblem({ error });
    }
  };
  // Pins being written, one request at a time each: a change made meanwhile is picked up by the
  // running loop, so an older write can never land after a newer one.
  const writing = useRef(new Set<string>());
  const writePin = async (store: string, node: string): Promise<void> => {
    if (writing.current.has(node)) return;
    writing.current.add(node);
    try {
      for (let data = unsynced.current.get(node); data !== undefined;) {
        try {
          if (data === null) await calls.deletePin(store, node, life.current?.signal);
          else await calls.putPin(store, node, data, life.current?.signal);
          if (unsynced.current.get(node) === data) {
            unsynced.current.delete(node);
            written.current.set(node, data);
          }
          if (await stored.refresh(life.current?.signal)) {
            // Saved pins now include every write so far; drop the page's copies unless changed since.
            const seen = new Map(written.current);
            written.current.clear();
            setEdits((e) => {
              const rest = { ...e };
              for (const [id, d] of seen) if (rest[id] === d) Reflect.deleteProperty(rest, id);
              return rest;
            });
          }
        } catch (error) {
          if (life.current?.signal.aborted === true) return;
          setProblem({ error });
        }
        const next = unsynced.current.get(node);
        // A failed write stays unsynced for the next good read; only a newer change goes on now.
        data = next === data ? undefined : next;
      }
    } finally {
      writing.current.delete(node);
    }
  };
  // Whatever isn't saved is written after every good read, one pin at a time, so a failure
  // neither holds back the others nor is forgotten.
  const { dataUpdatedAt } = stored.query;
  useEffect(() => {
    if (pinStore === null) return;
    for (const node of unsynced.current.keys()) void writePin(pinStore, node);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new read retries
  }, [dataUpdatedAt]);
  const setPin = (node: string, data: Record<string, unknown> | null): void => {
    setEdits((e) => ({ ...e, [node]: data }));
    if (storeId === null) return;
    unsynced.current.set(node, data);
    if (pinStore !== null) void writePin(pinStore, node);
  };
  const loadSample = (id: string): void => {
    if (storeId === null || id === '') return;
    void attempt(async () => {
      const sample = await calls.getSample(storeId, id, life.current?.signal);
      setSettings((s) => ({ ...s, triggerText: JSON.stringify(sample.data, null, 2) }));
    });
  };
  const saveSample = (): void => {
    if (storeId === null || saving) return;
    const built = buildRequest(
      definition,
      { ...emptySettings(), triggerText: settings.triggerText },
      {
        kind: 'run',
      },
    );
    if (!built.ok) {
      setProblem({ message: built.message });
      return;
    }
    if (sampleName.trim() === '') {
      setProblem({ message: 'Name the sample first.' });
      return;
    }
    const data = built.body.trigger?.body ?? {};
    setSavedCount(0);
    setSaving(true);
    void attempt(async () => {
      try {
        await calls.createSample(
          storeId,
          { name: sampleName.trim(), data, contains_personal_data: personal },
          life.current?.signal,
        );
        setSampleName('');
        setSavedCount((n) => n + 1);
        await stored.refresh(life.current?.signal);
      } finally {
        setSaving(false);
      }
    });
  };

  const saveCase = (): void => {
    if (storeId === null || result === null || result.request === null || savingCase) return;
    const ran = result.request;
    const name = caseName;
    setSavedCase(null);
    if (!TEST_CASE_NAME.test(name)) {
      setProblem({
        message: 'Name the test case with up to 100 letters, digits, _ or -, no spaces.',
      });
      return;
    }
    const nodes = catalog.data?.nodes;
    const file = caseFromRun(
      ran,
      result.events,
      nodes === undefined ? null : sendingNodes(ran.definition, nodes),
    );
    setSavingCase(true);
    void attempt(async () => {
      try {
        await calls.createTestCase(storeId, name, file);
        setCaseName('');
        setSavedCase(name);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'payload_too_large') {
          setProblem({
            // MAX_TEST_CASE_BYTES; the contract's values stay out of the builder chunk.
            message:
              'This test case is over 64 KiB, mostly from large pins or a large trigger body. Unpin big outputs or trim the trigger, run again and save.',
          });
          return;
        }
        // Saves create only, so a name already taken is the only conflict.
        if (!(error instanceof ApiError && error.code === 'revision_conflict')) throw error;
        setProblem({ message: `A test case named ${name} already exists. Pick another name.` });
      } finally {
        setSavingCase(false);
      }
    });
  };

  const total = result?.events.length ?? 0;
  const shown = result?.shown ?? 0;
  const show = (n: number): void => {
    if (result !== null) onResult({ ...result, shown: Math.max(1, Math.min(total, n)) });
  };
  const stale = result !== null && result.definition !== definition;
  // The api runs a saved case against the stored definition, so a case made from an unpublished
  // draft would fail there. Same test as publish's, so publishing always clears it.
  const { saved } = props;
  const saveable = storeId !== null && result !== null && !stale && result.request !== null;
  // Diffed only once there is a result to save: a 200-step diff on every key press is what made
  // typing in a large workflow slow (D-1902).
  const draftIsStored = useMemo(
    () => !saveable || saved === undefined || draftChanges(saved, definition).length === 0,
    [saveable, definition, saved],
  );
  const canSaveCase = saveable && draftIsStored;
  // Playback ends by itself at the last event, or when an edit makes the result stale.
  const moving = playing && result !== null && !stale && result.shown < result.events.length;
  // Once stopped by an edit or the end, it stays stopped: Undo mustn't set it moving again.
  if (playing && !moving) setPlaying(false);
  // Playback only moves when the author presses Play, at the run page's pace (REQ-354).
  usePlayTimer(moving, shown, () => {
    if (result !== null) onResult({ ...result, shown: Math.min(result.shown + 1, total) });
  });

  const pinned = Object.keys(pins).filter((id) => definition.nodes.some((n) => n.id === id));
  const ais = aiSteps(definition);
  const liveOn = realModel && liveOffered && ais.length > 0;
  const gates = approvalSteps(definition);
  return (
    <section aria-labelledby={titleId} className="grid gap-3 rounded-control border p-3">
      <h2 id={titleId} ref={titleRef} tabIndex={-1} className="m-0 text-base">
        Simulation
      </h2>
      <p className="m-0 text-sm text-fg-muted">{SIMULATION_NOTICE}</p>
      <label htmlFor={triggerId} className="grid gap-1 text-sm">
        Sample trigger body (JSON)
        <textarea
          id={triggerId}
          rows={4}
          value={settings.triggerText}
          onChange={(e) => {
            setSettings((s) => ({ ...s, triggerText: e.target.value }));
            setSavedCount(0);
          }}
          className={FIELD_CODE}
        />
      </label>
      {storeId !== null && (stored.query.data?.triggers.length ?? 0) > 0 && (
        <label htmlFor={sampleId} className="grid gap-1 text-sm">
          Use a saved sample
          <select
            id={sampleId}
            value=""
            onChange={(e) => {
              loadSample(e.target.value);
            }}
            className="w-fit rounded-control border px-2 py-1"
          >
            <option value="">Choose a sample…</option>
            {stored.query.data?.triggers.map((t) => (
              <option key={t.id} value={t.id}>
                {t.contains_personal_data ? `${t.name} (personal data)` : t.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {storeId !== null && (
        <div className="flex flex-wrap items-end gap-2">
          <label htmlFor={nameId} className="grid gap-1 text-sm">
            Sample name
            <input
              id={nameId}
              value={sampleName}
              maxLength={120}
              onChange={(e) => {
                setSampleName(e.target.value);
                setSavedCount(0);
              }}
              className="rounded-control border px-2 py-1"
            />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={personal}
              onChange={(e) => {
                setPersonal(e.target.checked);
              }}
            />
            Contains personal data
          </label>
          <Button variant="secondary" className={SMALL} aria-disabled={saving} onClick={saveSample}>
            Save as a sample
          </Button>
          <span aria-live="polite" className="text-xs">
            {savedCount > 0 && <span key={savedCount}>Saved the sample.</span>}
          </span>
        </div>
      )}
      {storeId !== null && captureOn && (
        <CaptureSample
          workflowId={storeId}
          name={sampleName.trim() === '' ? 'Captured request' : sampleName.trim()}
          onError={(error) => {
            setProblem({ error });
          }}
          onCaptured={(id) => {
            void attempt(async () => {
              await stored.refresh(life.current?.signal);
              const sample = await calls.getSample(storeId, id, life.current?.signal);
              setSettings((s) => ({ ...s, triggerText: JSON.stringify(sample.data, null, 2) }));
            });
          }}
        />
      )}
      {storeId !== null && stored.query.isError && stored.query.data === undefined && (
        <p className="m-0 text-sm text-fg-muted">
          {"Saved samples and pins didn't load, so pins last only while this page is open."}
        </p>
      )}
      {gates.map((n) => (
        <label key={n.id} className="grid gap-1 text-sm">
          {`Simulated decision for ${n.id}`}
          <select
            value={settings.approvals[n.id] ?? 'approve'}
            onChange={(e) => {
              const decision = e.target.value === 'reject' ? 'reject' : 'approve';
              setSettings((s) => ({ ...s, approvals: { ...s.approvals, [n.id]: decision } }));
            }}
            className="w-fit rounded-control border px-2 py-1"
          >
            <option value="approve">Approve</option>
            <option value="reject">Reject</option>
          </select>
        </label>
      ))}
      {liveOffered && ais.length > 0 && (
        <div className="grid gap-1 text-sm">
          <label htmlFor={realModelId} className="flex items-center gap-2">
            <input
              id={realModelId}
              type="checkbox"
              checked={realModel}
              aria-describedby={`${realModelId}-note`}
              onChange={(e) => {
                setRealModel(e.target.checked);
              }}
            />
            Use the real model for AI steps
          </label>
          <p id={`${realModelId}-note`} className="m-0 text-xs text-fg-muted">
            {realModel
              ? "Each AI step calls the model through its route, else the workspace's default route, and every call is billed: at most 10 a simulation, and Relay's AI budgets apply. Every other step stays simulated."
              : 'Off: AI steps answer from their simulated settings below, at no cost.'}
          </p>
        </div>
      )}
      {!liveOn &&
        ais.map((n) => (
          <AiChoice
            key={n.id}
            node={n}
            value={Object.hasOwn(settings.ai, n.id) ? (settings.ai[n.id] ?? NO_AI) : NO_AI}
            onChange={(next) => {
              setSettings((s) => ({ ...s, ai: { ...s.ai, [n.id]: next } }));
            }}
          />
        ))}
      {pinned.length > 0 && (
        <section aria-labelledby={pinsTitleId} className="grid gap-1">
          <h3 id={pinsTitleId} ref={pinsRef} tabIndex={-1} className="m-0 text-sm">
            Pinned outputs
          </h3>
          <p className="m-0 text-xs text-fg-muted">
            {pinStore === null
              ? 'A pinned step uses this output in simulations instead of running. Pins last while this page is open.'
              : 'A pinned step uses this output in simulations instead of running. Real runs never read pins.'}
          </p>
          <ul className="m-0 grid gap-1 pl-5 text-sm">
            {pinned.map((id) => (
              <li key={id} className="flex items-center gap-2">
                {id}
                <Button
                  variant="ghost"
                  className={SMALL}
                  aria-label={`Unpin ${id}`}
                  onClick={() => {
                    setPin(id, null);
                    focusOn(pinned.length > 1 ? 'pins' : 'title');
                  }}
                >
                  Unpin
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className="m-0 text-sm">
        {selected === null ? 'No step selected.' : `Selected step: ${selected}.`}
      </p>
      {/* Never disabled: a button disabled under focus drops focus to the page. */}
      <div role="toolbar" aria-label="Simulate" className="flex flex-wrap gap-1">
        <Button
          className={SMALL}
          aria-disabled={busy}
          onClick={() => {
            void run({ kind: 'run' });
          }}
        >
          Run with sample
        </Button>
        <Button
          variant="secondary"
          className={SMALL}
          aria-disabled={busy || selected === null}
          onClick={() => {
            needStep((node) => ({ kind: 'up_to', node }));
          }}
        >
          Test up to here
        </Button>
        <Button
          variant="secondary"
          className={SMALL}
          aria-disabled={busy || selected === null}
          onClick={() => {
            needStep((node) => ({ kind: 'step', node, last: result?.events ?? [] }));
          }}
        >
          Test this step
        </Button>
        {result !== null && (
          <Button
            variant="ghost"
            className={SMALL}
            onClick={() => {
              onResult(null);
              focusOn('title');
            }}
          >
            Clear the result
          </Button>
        )}
      </div>
      {/* aria-live, not role="status": the editor's own status stays the page's one status. */}
      <p aria-live="polite" className="m-0 min-h-5 text-sm">
        {busy
          ? liveOn
            ? 'Simulating, with AI steps on the real model…'
            : 'Simulating…'
          : result === null
            ? ''
            : liveResult
              ? "Simulation finished. AI steps answered from the real model, so it can't be saved as a test case."
              : 'Simulation finished.'}
      </p>
      {problem !== null &&
        ('error' in problem ? (
          <ErrorBanner error={problem.error} />
        ) : (
          <p role="alert" className="m-0 text-sm text-danger-text">
            {problem.message}
          </p>
        ))}
      {result !== null && (
        <section aria-labelledby={resultTitleId} className="grid gap-2">
          <h3 id={resultTitleId} className="m-0 text-sm">
            Simulation result
          </h3>
          {stale && (
            <p className="m-0 text-sm text-warning-text">
              Your draft changed after this simulation. Run it again to see the new path.
            </p>
          )}
          {saveable && !draftIsStored && (
            <p className="m-0 text-sm text-fg-muted">
              Test cases run against the workflow as the server holds it. Publish this draft first,
              then run it again to save it as a test case.
            </p>
          )}
          {canSaveCase && (
            <div className="flex flex-wrap items-end gap-2">
              <label htmlFor={caseNameId} className="grid gap-1 text-sm">
                Test case name
                <input
                  id={caseNameId}
                  value={caseName}
                  maxLength={100}
                  onChange={(e) => {
                    setCaseName(e.target.value);
                  }}
                  className="rounded-control border px-2 py-1 font-mono"
                />
              </label>
              <Button
                variant="secondary"
                className={SMALL}
                aria-disabled={savingCase}
                onClick={saveCase}
              >
                Save as a test case
              </Button>
              <span aria-live="polite" className="text-xs">
                {savedCase !== null && props.workflowId !== undefined && (
                  <>
                    {`Saved test case ${savedCase}. It expects this end, path and sends. `}
                    <a href={hrefFor({ name: 'workflow_tests', workflowId: props.workflowId })}>
                      Open the Tests page
                    </a>
                  </>
                )}
              </span>
            </div>
          )}
          <PlaybackBar
            noun="event"
            at={shown}
            total={total}
            playing={moving}
            unavailable={stale}
            onGo={(n) => {
              setPlaying(false);
              show(n);
            }}
            onPlay={() => {
              if (shown >= total) show(1);
              setPlaying(true);
            }}
            onPause={() => {
              setPlaying(false);
            }}
            onHold={() => {
              setPlaying(false);
            }}
          >
            <span aria-live="polite" className="text-xs">
              {`Showing ${String(shown)} of ${String(total)}`}
            </span>
          </PlaybackBar>
          <ol className="m-0 grid gap-1 pl-5 text-sm">
            {result.events.map((e, i) => (
              <li
                key={i}
                aria-current={i === shown - 1 ? 'step' : undefined}
                className={
                  i === shown - 1 ? 'font-medium' : i < shown ? undefined : 'text-fg-subtle'
                }
              >
                {describeEvent(e)}
                {e.type === 'step' &&
                  pinnableOutput(e) !== null &&
                  !Object.hasOwn(pins, e.node_id) && (
                    <Button
                      variant="ghost"
                      className={`${SMALL} ml-2`}
                      onClick={() => {
                        setPin(e.node_id, pinnableOutput(e));
                        focusOn('pins');
                      }}
                    >
                      {`Pin ${e.node_id}'s output`}
                    </Button>
                  )}
                {e.type === 'step' && (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-xs">{`${e.node_id}: input and output`}</summary>
                    <pre className="m-0 overflow-auto text-xs">
                      {JSON.stringify({ input: e.input, output: e.output ?? null }, null, 2)}
                    </pre>
                  </details>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
    </section>
  );
}
