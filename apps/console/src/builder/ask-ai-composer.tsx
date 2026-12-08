import { useId, useState, type JSX, type ReactNode } from 'react';
import { Button } from '../components/button.js';
import { AnswersEditor, type AnswerRename } from './answers-editor.js';
import { Commit } from './commit-input.js';
import {
  answersOf,
  composePrompt,
  composeSchema,
  instructionsProblem,
  isInputPath,
  newAnswer,
  newTag,
  parsePrompt,
  type PromptParts,
} from './composer.js';
import { DataPicker } from './data-picker.js';
import type { NodeDef } from './edits.js';
import type { FieldData } from './step-form.js';
import { TemplateChips } from './template-chips.js';
import { templateParts } from './template-parts.js';

export type { AnswerRename } from './answers-editor.js';

const SMALL = 'justify-self-start px-2! py-0.5! text-xs';

/** A custom prompt as composer parts: its data becomes inputs, and the text keeps each path. */
export function fromCustom(prompt: string, tag: string): PromptParts {
  const parts = templateParts(prompt);
  const paths = parts.flatMap((p) =>
    p.kind === 'ref' && p.ref.kind !== 'not_data' && isInputPath(p.ref.path) ? [p.ref.path] : [],
  );
  // Every reference leaves the text, so no data sits outside a fence; a path stays as a pointer.
  const instructions = parts
    .map((p) =>
      // A lone {{ left in the text would pair with a fence's }}, so it's broken up too.
      p.kind === 'text'
        ? p.text.replace(/\{(?=\{)/g, '{ ')
        : `[${p.ref.kind === 'not_data' ? 'data' : p.ref.path}]`,
    )
    .join('')
    .trim();
  return { instructions, inputs: [...new Set(paths)].slice(0, 50), tag };
}

/** The hash a `{"$prompt": hash}` registry reference names, or null for any other prompt. */
function savedPromptOf(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const hash: unknown = Reflect.get(raw, '$prompt');
  return typeof hash === 'string' ? hash : null;
}

/**
 * The "Ask AI" composer (REQ-321): instructions, fenced inputs and answer fields, written into
 * the step's own `prompt` and `output_schema`. A prompt or schema it didn't write shows in the
 * plain field passed in, with a way to start the composer from it (D-1040).
 */
export function AskAiComposer(props: {
  node: NodeDef;
  data?: FieldData;
  onParam: (key: 'prompt' | 'output_schema', value: unknown) => void;
  onRename: (rename: AnswerRename, schema: Record<string, unknown>) => void;
  onLeave: () => void;
  /** The plain prompt field, for a prompt the composer didn't write. */
  customPrompt: ReactNode;
  /** The raw JSON field, for a schema the composer didn't write. */
  customSchema: ReactNode;
  /** The last check's findings on the prompt and the schema (REQ-323). */
  notes: ReactNode;
}): JSX.Element {
  const { node, data, onParam, onLeave } = props;
  const id = useId();
  const [tag] = useState(() => newTag());
  const [picking, setPicking] = useState(false);
  const raw = node.params?.['prompt'];
  const prompt = typeof raw === 'string' ? raw : '';
  const saved = savedPromptOf(raw);
  const parts = parsePrompt(prompt, tag);
  const answers = answersOf(node.params?.['output_schema']);
  const writePrompt = (next: PromptParts): void => {
    onParam('prompt', composePrompt(next));
    onLeave();
  };
  const inputsText = parts === null ? '' : parts.inputs.map((p) => `{{${p}}}`).join('');

  return (
    <section aria-labelledby={`${id}-ask`} className="grid gap-3">
      <h4 id={`${id}-ask`} className="m-0 text-sm">
        What to ask
      </h4>
      {saved !== null ? (
        // Composing here would replace the registry version with inline text (REQ-282).
        <p className="m-0 text-xs text-fg-muted">
          This step uses a saved prompt, <code className="font-mono">{saved.slice(0, 12)}</code>.
          The builder keeps the reference as it is; a new version comes from the prompts API.
        </p>
      ) : parts === null ? (
        <>
          {props.customPrompt}
          <p className="m-0 text-xs text-fg-muted">
            This prompt was written by hand. The composer can rebuild it with each piece of data
            fenced as an input; Undo brings this one back.
          </p>
          <Button
            variant="secondary"
            className={SMALL}
            onClick={() => {
              writePrompt(fromCustom(prompt, tag));
            }}
          >
            Use the composer
          </Button>
        </>
      ) : (
        <>
          <Commit
            label="Instructions"
            value={parts.instructions}
            multiline
            live
            onLeave={onLeave}
            check={instructionsProblem}
            onCommit={(instructions) => {
              onParam('prompt', composePrompt({ ...parts, instructions }));
            }}
          />
          <div className="grid gap-1 text-sm">
            <p className="m-0 font-medium">Inputs</p>
            <p className="m-0 text-xs text-fg-muted">
              Each input is fenced off as untrusted data, so the AI reads it but doesn’t take orders
              from it.
            </p>
            {parts.inputs.length === 0 && <p className="m-0 text-xs">No inputs yet.</p>}
            {data !== undefined && (
              <>
                <TemplateChips
                  field="Inputs"
                  text={inputsText}
                  label={data.label}
                  state={data.state}
                  onRemove={(part) => {
                    const path = part.ref.kind === 'not_data' ? '' : part.ref.path;
                    writePrompt({ ...parts, inputs: parts.inputs.filter((p) => p !== path) });
                  }}
                />
                <Button
                  variant="secondary"
                  className={SMALL}
                  disabled={parts.inputs.length >= 50}
                  onClick={() => {
                    data.onOpen?.();
                    setPicking(true);
                  }}
                >
                  Add an input…
                </Button>
                <DataPicker
                  open={picking}
                  field="the inputs"
                  sources={data.sources}
                  {...(data.notice === undefined ? {} : { notice: data.notice })}
                  returnFocus
                  onCancel={() => {
                    setPicking(false);
                  }}
                  onPick={(path) => {
                    setPicking(false);
                    if (isInputPath(path) && !parts.inputs.includes(path)) {
                      writePrompt({ ...parts, inputs: [...parts.inputs, path] });
                    }
                  }}
                />
              </>
            )}
          </div>
        </>
      )}
      {/* The raw field carries the "Answers" label itself, so the heading is for the editor. */}
      {answers !== null && <h4 className="m-0 text-sm">Answers</h4>}
      {answers === null ? (
        <>
          {props.customSchema}
          <p className="m-0 text-xs text-fg-muted">
            This schema uses more than answer fields can show. Starting over replaces it; Undo
            brings it back.
          </p>
          <Button
            variant="secondary"
            className={SMALL}
            onClick={() => {
              onParam('output_schema', composeSchema([newAnswer('text', [])]));
              onLeave();
            }}
          >
            Start over with answer fields
          </Button>
        </>
      ) : (
        <AnswersEditor
          answers={answers}
          onSchema={(schema) => {
            onParam('output_schema', schema);
          }}
          onRename={props.onRename}
          onLeave={onLeave}
        />
      )}
      {props.notes}
    </section>
  );
}
