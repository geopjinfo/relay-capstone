import { useEffect, useId, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import type { SimulationEvent } from '@relay/contract';
import { Button } from '../components/button.js';
import { JsonView } from '../components/json-view.js';
import { caretPosition, indentText, inferSchema, inputHints } from './code-step.js';
import type { DataSource } from './data-sources.js';
import type { NodeDef } from './edits.js';
import type { Issue } from './issues.js';

export type CodeStepEvent = Extract<SimulationEvent, { type: 'step' }>;

/** What the code panel knows of the last simulation, and how to start one (REQ-498). */
export interface CodeRun {
  /** This step's last simulated attempt, or null when the last result didn't reach it. */
  readonly last: CodeStepEvent | null;
  /** The draft changed since that result. */
  readonly stale: boolean;
  /** A simulation result is on screen, whether or not it reached this step. */
  readonly ran: boolean;
  /** The last run asked for here didn't start or didn't finish; the Simulation panel says why. */
  readonly failed: boolean;
  /** Runs the simulator up to this step with the Simulation panel's trigger and settings. */
  readonly onRun: () => void;
  readonly busy: boolean;
}

const BOX =
  'w-full rounded-control border px-2 py-1 font-mono text-xs leading-5 [tab-size:2] whitespace-pre';

// The step event's input is the step's resolved params; the code itself gets their `input`.
function resolvedInput(last: CodeStepEvent | null): unknown {
  const params: unknown = last?.input;
  if (typeof params !== 'object' || params === null || !Object.hasOwn(params, 'input'))
    return undefined;
  return Object.getOwnPropertyDescriptor(params, 'input')?.value;
}

/**
 * The code step's editor (REQ-498): a plain `<textarea>`, since the console's CSP rules out an
 * editor that evaluates code, with indenting, the line and column, hints for what `input` holds,
 * and "Run with sample" through the simulator whose output can become the step's output schema.
 */
export function CodeEditor(props: {
  node: NodeDef;
  sources: readonly DataSource[];
  issues: readonly Issue[];
  run?: CodeRun;
  onParam: (key: string, value: unknown) => void;
  onLeave: () => void;
}): JSX.Element {
  const { node, run } = props;
  const id = useId();
  const source = typeof node.params?.['source'] === 'string' ? node.params['source'] : '';
  const language = node.params?.['language'] === 'typescript' ? 'TypeScript' : 'JavaScript';
  const box = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  // Escape hands Tab back to the page, so the box is never a keyboard trap (WCAG 2.1.2).
  const [tabMoves, setTabMoves] = useState(false);
  const [selection, setSelection] = useState<{ start: number; end: number; n: number } | null>(
    null,
  );
  useEffect(() => {
    if (selection === null) return;
    box.current?.setSelectionRange(selection.start, selection.end);
  }, [selection]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Escape') {
      setTabMoves(true);
      return;
    }
    if (e.key !== 'Tab' || tabMoves || e.ctrlKey || e.altKey || e.metaKey) {
      if (e.key !== 'Tab' && e.key !== 'Shift') setTabMoves(false);
      return;
    }
    e.preventDefault();
    const el = e.currentTarget;
    const next = indentText(source, el.selectionStart, el.selectionEnd, e.shiftKey);
    props.onParam('source', next.text);
    setCaret(next.start);
    setSelection((s) => ({ start: next.start, end: next.end, n: (s?.n ?? 0) + 1 }));
  };
  const { line, column } = caretPosition(source, Math.min(caret, source.length));

  const hints = inputHints(node.params?.['input'], props.sources, resolvedInput(run?.last ?? null));
  const last = run?.last ?? null;
  const output: unknown = last?.output;
  const helpId = `${id}-help`;
  const issuesId = `${id}-issues`;

  return (
    <div className="grid gap-2 text-sm">
      <label htmlFor={id} className="font-medium">
        {`Code (${language})`}
      </label>
      <textarea
        ref={box}
        id={id}
        rows={12}
        value={source}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-required
        aria-invalid={props.issues.some((i) => i.severity === 'error')}
        aria-describedby={[helpId, props.issues.length > 0 ? issuesId : ''].join(' ').trim()}
        onChange={(e) => {
          props.onParam('source', e.target.value);
          setCaret(e.target.selectionStart);
        }}
        onSelect={(e) => {
          setCaret(e.currentTarget.selectionStart);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          setTabMoves(false);
          props.onLeave();
        }}
        className={BOX}
      />
      <p id={helpId} className="m-0 flex flex-wrap justify-between gap-2 text-xs text-fg-muted">
        <span>
          The body of <code>function (input)</code>: return a JSON value that matches the output
          schema. Tab indents; press Escape, then Tab, to move on.
        </span>
        <span aria-live="off">{`Line ${String(line)}, column ${String(column)}`}</span>
      </p>
      {props.issues.length > 0 && (
        <ul id={issuesId} className="m-0 grid gap-0.5 pl-4 text-xs">
          {props.issues.map((i) => (
            <li key={i.key} className={i.severity === 'error' ? 'text-danger-text' : ''}>
              {`${i.severity === 'error' ? 'To fix' : 'To check'}: ${i.message}`}
            </li>
          ))}
        </ul>
      )}
      <section aria-labelledby={`${id}-hints`} className="grid gap-1">
        <h4 id={`${id}-hints`} className="m-0 text-xs font-medium">
          What <code>input</code> holds
        </h4>
        {hints.length === 0 ? (
          <p className="m-0 text-xs text-fg-muted">
            Nothing yet. Add keys to Input below, such as{' '}
            <code>{'{"order": "{{trigger.body}}"}'}</code>.
          </p>
        ) : (
          <ul className="m-0 grid gap-0.5 pl-4 text-xs">
            {hints.map((h) => (
              <li key={h.key}>
                <code>{`input.${h.key}`}</code>
                {h.type !== null && <span className="text-fg-muted">{`: ${h.type}`}</span>}
                {h.from !== null ? ` from ${h.from}` : h.text ? ' (text)' : ' (fixed value)'}
                {h.sample !== undefined && (
                  <span className="text-fg-muted">{`, for example ${h.sample}`}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {run !== undefined && (
        <div className="grid gap-1">
          {/* Never disabled: a button disabled under focus drops focus to the page. */}
          <Button
            variant="secondary"
            className="justify-self-start"
            aria-disabled={run.busy}
            onClick={() => {
              if (!run.busy) run.onRun();
            }}
          >
            {run.busy ? 'Running…' : 'Run code with sample'}
          </Button>
          <p className="m-0 text-xs text-fg-muted">
            Runs the simulator up to this step with the Simulation panel’s trigger body.
          </p>
          {run.failed && (
            <p role="alert" className="m-0 text-xs text-danger-text">
              The sample run didn’t finish. The Simulation panel says why.
            </p>
          )}
          {last === null && run.ran && !run.failed && (
            <p className="m-0 text-xs">
              The last sample run didn’t reach this step. The Simulation panel shows where it
              stopped.
            </p>
          )}
          {last !== null && (
            <div className="grid gap-1" role="group" aria-label="Last sample run">
              {(run.stale || run.failed) && (
                <p className="m-0 text-xs">This result is from before your last edit.</p>
              )}
              {last.status === 'succeeded' ? (
                <>
                  <p className="m-0 text-xs">This step returned:</p>
                  <div className="max-h-48 overflow-auto rounded-control bg-subtle p-2 text-xs [&_pre]:m-0">
                    <JsonView value={output} label="Output of the last sample run" />
                  </div>
                  <Button
                    variant="secondary"
                    className="justify-self-start"
                    onClick={() => {
                      props.onParam('output_schema', inferSchema(output));
                      props.onLeave();
                    }}
                  >
                    Use this output as the output schema
                  </Button>
                </>
              ) : (
                <p className="m-0 text-xs text-danger-text">
                  {last.status === 'failed'
                    ? `This step would fail: ${last.error?.message ?? 'no reason given'}`
                    : `This step would stop at status ${last.status}.`}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
