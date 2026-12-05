import { useEffect, useId, useRef, useState, type JSX } from 'react';
import type { SimulationEvent, WorkflowDefinition } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { simulate } from '../api/endpoints.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import {
  aiSteps,
  approvalSteps,
  buildRequest,
  describeEvent,
  emptySettings,
  SIMULATION_NOTICE,
  type AiSetting,
  type TestMode,
  type TestSettings,
} from './simulation.js';

const SMALL = 'px-2! py-0.5! text-xs';
const FIELD = 'rounded-control border px-2 py-1 font-mono text-xs';
const NO_AI: AiSetting = { custom: false, answerText: '{}', malformedOnce: false };

export interface SimulationResult {
  readonly events: readonly SimulationEvent[];
  /** The draft it ran, so an edit afterwards marks it out of date. */
  readonly definition: WorkflowDefinition;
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
            className={FIELD}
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
  /** The one selected step, if exactly one is. */
  selected: string | null;
  result: SimulationResult | null;
  onResult: (result: SimulationResult | null) => void;
}): JSX.Element {
  const { definition, selected, result, onResult } = props;
  const { client } = useApi();
  const [settings, setSettings] = useState<TestSettings>(emptySettings);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ error: unknown } | { message: string } | null>(null);
  const triggerId = useId();
  const pending = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      pending.current?.abort();
    },
    [],
  );

  const run = async (mode: TestMode): Promise<void> => {
    if (busy) return;
    const built = buildRequest(definition, settings, mode);
    if (!built.ok) {
      setProblem({ message: built.message });
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setProblem(null);
    try {
      const events = await simulate(client, built.body, controller.signal);
      onResult({ events, definition });
    } catch (error) {
      if (controller.signal.aborted) return;
      setProblem({ error });
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const needStep = (go: (node: string) => TestMode): void => {
    if (selected === null) {
      setProblem({ message: 'Select one step on the canvas first.' });
      return;
    }
    void run(go(selected));
  };

  const stale = result !== null && result.definition !== definition;
  const ais = aiSteps(definition);
  const gates = approvalSteps(definition);
  return (
    <section aria-labelledby="simulation-title" className="grid gap-3 rounded-control border p-3">
      <h2 id="simulation-title" className="m-0 text-base">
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
          }}
          className={FIELD}
        />
      </label>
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
      {ais.map((n) => (
        <AiChoice
          key={n.id}
          node={n}
          value={Object.hasOwn(settings.ai, n.id) ? (settings.ai[n.id] ?? NO_AI) : NO_AI}
          onChange={(next) => {
            setSettings((s) => ({ ...s, ai: { ...s.ai, [n.id]: next } }));
          }}
        />
      ))}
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
            }}
          >
            Clear the result
          </Button>
        )}
      </div>
      {/* aria-live, not role="status": the editor's own status stays the page's one status. */}
      <p aria-live="polite" className="m-0 min-h-5 text-sm">
        {busy ? 'Simulating…' : result === null ? '' : 'Simulation finished.'}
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
        <section aria-labelledby="simulation-result" className="grid gap-2">
          <h3 id="simulation-result" className="m-0 text-sm">
            Simulation result
          </h3>
          {stale && (
            <p className="m-0 text-sm text-warning-text">
              Your draft changed after this simulation. Run it again to see the new path.
            </p>
          )}
          <ol className="m-0 grid gap-1 pl-5 text-sm">
            {result.events.map((e, i) => (
              <li key={i}>
                {describeEvent(e)}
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
