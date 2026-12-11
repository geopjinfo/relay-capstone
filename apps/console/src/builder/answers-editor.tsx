import { useId, useState, type JSX } from 'react';
import { Button } from '../components/button.js';
import { Commit } from './commit-input.js';
import {
  answerProblems,
  ANSWER_KEY,
  COMPOSER_LIMITS,
  meaningOf,
  composeSchema,
  newAnswer,
  type Answer,
  type AnswerKind,
} from './composer.js';
import { FIELD_INPUT } from '../components/field.js';

/** A rename the editor applies with the new schema as one undo step (D-1042). */
export type AnswerRename =
  | { readonly kind: 'answer'; readonly from: string; readonly to: string }
  | { readonly kind: 'choice'; readonly field: string; readonly from: string; readonly to: string };

const SMALL = 'justify-self-start px-2! py-0.5! text-xs';
const KINDS: readonly { readonly kind: AnswerKind; readonly label: string }[] = [
  { kind: 'text', label: 'Text' },
  { kind: 'choice', label: 'Choice' },
  { kind: 'number', label: 'Number' },
  { kind: 'integer', label: 'Whole number' },
  { kind: 'yes_no', label: 'Yes or no' },
];

const optionalNumber = (whole: boolean) => (text: string) =>
  text.trim() === '' || (whole ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/).test(text.trim())
    ? null
    : whole
      ? 'A whole number, or leave it empty.'
      : 'A number, or leave it empty.';
const numberOf = (text: string): number | undefined =>
  text.trim() === '' ? undefined : Number(text.trim());

const dropKey = (o: Readonly<Record<string, string>>, key: string): Record<string, string> =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

type Bound = 'maxLength' | 'minimum' | 'maximum';

/** The answer with one bound set, or cleared with undefined. */
function withBound(a: Answer, key: Bound, n: number | undefined): Answer {
  const pick = (k: Bound): number | undefined => (k === key ? n : a[k]);
  const [maxLength, minimum, maximum] = [pick('maxLength'), pick('minimum'), pick('maximum')];
  return {
    key: a.key,
    kind: a.kind,
    description: a.description,
    required: a.required,
    options: a.options,
    meanings: a.meanings,
    ...(maxLength === undefined ? {} : { maxLength }),
    ...(minimum === undefined ? {} : { minimum }),
    ...(maximum === undefined ? {} : { maximum }),
  };
}

/** The answer as another kind: bounds dropped, and a choice starts with yes and no. */
function withKind(a: Answer, kind: AnswerKind): Answer {
  return {
    key: a.key,
    kind,
    description: a.description,
    required: a.required,
    options: kind === 'choice' ? (a.options.length > 0 ? a.options : ['yes', 'no']) : [],
    meanings: kind === 'choice' ? a.meanings : {},
  };
}

function freeChoice(options: readonly string[]): string {
  let n = options.length + 1;
  while (options.includes(`choice_${String(n)}`)) n++;
  return `choice_${String(n)}`;
}

function AnswerEditor(props: {
  answer: Answer;
  others: readonly string[];
  problems: readonly string[];
  /** Why a rename has to wait: it moves references, so it only goes with valid answers. */
  renameBlocked: string | null;
  onChange: (answer: Answer) => void;
  onRename: (rename: AnswerRename, answer: Answer) => void;
  onRemove: () => void;
  onLeave: () => void;
}): JSX.Element {
  const { answer: a, onChange, onLeave } = props;
  const kindId = useId();
  const reqId = useId();
  const set = (patch: Partial<Answer>): void => {
    onChange({ ...a, ...patch });
  };
  const bound = (key: Bound, label: string, whole: boolean) => (
    <Commit
      label={label}
      value={a[key] === undefined ? '' : String(a[key])}
      check={optionalNumber(whole)}
      live
      inputMode={whole ? 'numeric' : 'decimal'}
      onLeave={onLeave}
      onCommit={(text) => {
        onChange(withBound(a, key, numberOf(text)));
      }}
    />
  );
  return (
    <fieldset className="grid gap-2 rounded-control border p-2">
      <legend className="px-1 text-sm font-medium">{`Answer: ${a.key}`}</legend>
      <Commit
        label="Key"
        value={a.key}
        maxLength={64}
        onLeave={onLeave}
        check={(text) =>
          text !== a.key && props.renameBlocked !== null
            ? props.renameBlocked
            : !ANSWER_KEY.test(text)
              ? 'Start with a letter, then use lower case letters, digits and _.'
              : props.others.includes(text)
                ? `Another answer is already called ${text}.`
                : null
        }
        onCommit={(to) => {
          props.onRename({ kind: 'answer', from: a.key, to }, { ...a, key: to });
        }}
      />
      <div className="grid gap-1 text-sm">
        <label htmlFor={kindId} className="font-medium">
          Kind
        </label>
        <select
          id={kindId}
          value={a.kind}
          onChange={(e) => {
            const kind = KINDS.find((k) => k.kind === e.target.value)?.kind;
            if (kind !== undefined) onChange(withKind(a, kind));
            onLeave();
          }}
          className={FIELD_INPUT}
        >
          {KINDS.map((k) => (
            <option key={k.kind} value={k.kind}>
              {k.label}
            </option>
          ))}
        </select>
      </div>
      <Commit
        label="What it is"
        value={a.description}
        maxLength={500}
        live
        onLeave={onLeave}
        check={() => null}
        onCommit={(description) => {
          set({ description });
        }}
      />
      <label htmlFor={reqId} className="flex items-center gap-2 text-sm">
        <input
          id={reqId}
          type="checkbox"
          checked={a.required}
          onChange={(e) => {
            set({ required: e.target.checked });
            onLeave();
          }}
        />
        Always answered
      </label>
      {a.kind === 'text' && bound('maxLength', 'Longest answer, in characters', true)}
      {(a.kind === 'number' || a.kind === 'integer') && (
        <>
          {bound('minimum', 'Smallest', a.kind === 'integer')}
          {bound('maximum', 'Largest', a.kind === 'integer')}
        </>
      )}
      {a.kind === 'choice' && (
        <ul aria-label={`Choices for ${a.key}`} className="m-0 grid list-none gap-2 p-0">
          {a.options.map((o, i) => (
            // By place, not value: a rename keeps the row, and focus with it.
            <li key={i} className="grid gap-1 border-l-2 pl-2">
              <Commit
                label={`Choice ${String(i + 1)}`}
                value={o}
                maxLength={200}
                onLeave={onLeave}
                check={(text) =>
                  text.trim() !== o && props.renameBlocked !== null
                    ? props.renameBlocked
                    : text.trim() === ''
                      ? 'A choice can’t be blank.'
                      : a.options.some((x, j) => j !== i && x === text.trim())
                        ? 'Each choice once.'
                        : null
                }
                onCommit={(text) => {
                  const to = text.trim();
                  if (to === o) return;
                  const meaning = Object.hasOwn(a.meanings, o) ? a.meanings[o] : undefined;
                  const meanings = dropKey(a.meanings, o);
                  props.onRename(
                    { kind: 'choice', field: a.key, from: o, to },
                    {
                      ...a,
                      options: a.options.map((x) => (x === o ? to : x)),
                      meanings: meaning === undefined ? meanings : { ...meanings, [to]: meaning },
                    },
                  );
                }}
              />
              <Commit
                label={`What ${o} means`}
                value={meaningOf(a, o)}
                maxLength={500}
                live
                onLeave={onLeave}
                check={() => null}
                onCommit={(meaning) => {
                  set({ meanings: { ...a.meanings, [o]: meaning } });
                }}
              />
              <Button
                variant="secondary"
                className={SMALL}
                disabled={a.options.length === 1}
                onClick={() => {
                  set({
                    options: a.options.filter((x) => x !== o),
                    meanings: dropKey(a.meanings, o),
                  });
                  onLeave();
                }}
              >
                Remove <span className="sr-only">{`choice ${o}`}</span>
              </Button>
            </li>
          ))}
          <li>
            <Button
              variant="secondary"
              className={SMALL}
              disabled={a.options.length >= COMPOSER_LIMITS.options}
              onClick={() => {
                set({ options: [...a.options, freeChoice(a.options)] });
                onLeave();
              }}
            >
              Add a choice <span className="sr-only">{`to ${a.key}`}</span>
            </Button>
          </li>
        </ul>
      )}
      {props.problems.map((p) => (
        <p key={p} className="m-0 text-xs text-danger-text">
          {p}
        </p>
      ))}
      <Button variant="secondary" className={SMALL} onClick={props.onRemove}>
        Remove <span className="sr-only">{`answer ${a.key}`}</span>
      </Button>
    </fieldset>
  );
}

/**
 * An AI step's answer fields (REQ-321): each answer's key, kind, description and bounds, and a
 * choice's values and meanings. A change that leaves every answer valid is written at once; a key
 * or choice renamed goes through `onRename`, so what reads it moves too (D-1042).
 */
export function AnswersEditor(props: {
  answers: readonly Answer[];
  onSchema: (schema: Record<string, unknown>) => void;
  onRename: (rename: AnswerRename, schema: Record<string, unknown>) => void;
  onLeave: () => void;
}): JSX.Element {
  const { onLeave } = props;
  // An edit that leaves an answer invalid stays here with its reason; the schema keeps the last
  // good answers. Any change to the saved schema, Undo included, replaces the draft.
  const saved = JSON.stringify(composeSchema(props.answers));
  const [local, setLocal] = useState({ saved, draft: props.answers });
  const shown = local.saved === saved ? local : { saved, draft: props.answers };
  if (shown !== local) setLocal(shown);
  const answers = shown.draft;
  const problems = answerProblems(answers);
  const write = (next: readonly Answer[]): void => {
    setLocal({ saved, draft: next });
    if (answerProblems(next).every((p) => p.index < 0)) props.onSchema(composeSchema(next));
  };
  return (
    <>
      {answers.map((a, i) => (
        <AnswerEditor
          key={i}
          answer={a}
          others={answers.filter((_, j) => j !== i).map((x) => x.key)}
          problems={problems.filter((p) => p.index === i).map((p) => p.message)}
          renameBlocked={
            problems.some((p) => p.index >= 0)
              ? 'Fix the problems on the answers first, then rename.'
              : null
          }
          onLeave={onLeave}
          onChange={(next) => {
            write(answers.map((x, j) => (j === i ? next : x)));
          }}
          onRename={(rename, next) => {
            const all = answers.map((x, j) => (j === i ? next : x));
            if (answerProblems(all).every((p) => p.index < 0)) {
              props.onRename(rename, composeSchema(all));
            }
          }}
          onRemove={() => {
            write(answers.filter((_, j) => j !== i));
            onLeave();
          }}
        />
      ))}
      {problems
        .filter((p) => p.index < 0)
        .map((p) => (
          <p key={p.message} className="m-0 text-xs text-danger-text">
            {p.message}
          </p>
        ))}
      <Button
        variant="secondary"
        className={SMALL}
        disabled={answers.length >= 50}
        onClick={() => {
          write([
            ...answers,
            newAnswer(
              'text',
              answers.map((a) => a.key),
            ),
          ]);
          onLeave();
        }}
      >
        Add an answer
      </Button>
    </>
  );
}
