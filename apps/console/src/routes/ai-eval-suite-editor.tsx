import { useEffect, useId, useState, type JSX } from 'react';
import type { EvalCase, EvalSuite, EvalSuiteSave } from '@relay/contract';
import {
  EVAL_SUITE_NAME,
  EvalCaseCheck,
  EvalSuiteSaveCheck,
} from '@relay/contract/eval-suite-save';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { FIELD_CODE, FIELD_TEXTAREA } from '../components/field.js';
import { Loading } from '../components/loading.js';
import { Panel } from '../components/panel.js';
import { useUndoToast } from '../components/undo-toast.js';
import { VERBS } from '../copy/copy.js';
import { useEvalSuite, useSaveEvalSuite } from '../hooks/use-evals.js';
import { CARD_CELL, CARD_ROW, retryUnlessRefused, Table } from './ai-evals-parts.js';

interface Row {
  key: string;
  id: string;
  input: string;
  expected: string;
}

// A counter, not crypto.randomUUID: that needs a secure context, and a plain-HTTP console has none.
let rowKeys = 0;

const toRow = (c?: EvalCase): Row => ({
  key: `case-${String(++rowKeys)}`,
  id: c?.id ?? '',
  input: c === undefined ? '{}' : JSON.stringify(c.input),
  expected: c === undefined ? '{}' : JSON.stringify(c.expected),
});

const CASE_COLUMNS = [
  ['id', 'Case id'],
  ['input', 'Input (JSON)'],
  ['expected', 'Expected (JSON)'],
] as const;

type Errors = ReadonlyMap<string, string>;
const NONE: Errors = new Map();

/** The error at `field` or under it, such as the api's `cases.0.expected.category`. */
const errorAt = (errors: Errors, field: string): string | undefined =>
  errors.get(field) ?? [...errors].find(([path]) => path.startsWith(`${field}.`))?.[1];

/** Builds the save body and runs the contract's save checks on it, keyed by dotted path. */
function check(
  form: { name: string; prompt: string; schema: string; model: string; rows: readonly Row[] },
  base: EvalSuite | null,
): { body: EvalSuiteSave | null; errors: Errors } {
  const errors = new Map<string, string>();
  const json = (path: string, text: string): unknown => {
    try {
      const value: unknown = JSON.parse(text);
      return value;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      errors.set(path, 'Not valid JSON.');
      return null;
    }
  };
  if (base === null && !EVAL_SUITE_NAME.test(form.name)) {
    errors.set('name', '1 to 64 of a-z, 0-9, _, . and -, starting with a letter or digit');
  }
  const model = form.model.trim();
  const parsed = EvalSuiteSaveCheck.safeParse({
    expectedVersion: base?.version ?? 0,
    // Prompts aren't edited here: an existing suite keeps its newest version's text.
    prompt: base?.prompt ?? form.prompt,
    output_schema: json('output_schema', form.schema),
    model: model === '' ? null : model,
    cases: form.rows.map((r, i) => ({
      id: r.id,
      input: json(`cases.${String(i)}.input`, r.input),
      expected: json(`cases.${String(i)}.expected`, r.expected),
    })),
  });
  for (const issue of parsed.error?.issues ?? []) {
    const path = issue.path.map(String).join('.');
    if (!errors.has(path)) errors.set(path, issue.message);
  }
  return { body: parsed.success && errors.size === 0 ? parsed.data : null, errors };
}

/** A text control with its error line tied to it; a case cell names it by `aria-label`. */
function TextField(props: {
  id: string;
  label: string;
  inTable?: boolean;
  rows?: number;
  error: string | undefined;
  value: string;
  onChange: (value: string) => void;
}): JSX.Element {
  const { id, error, rows } = props;
  const control = {
    id,
    value: props.value,
    spellCheck: false,
    'aria-label': props.inTable === true ? props.label : undefined,
    'aria-invalid': error !== undefined,
    'aria-describedby': error === undefined ? undefined : `${id}-error`,
    onChange: (e: { currentTarget: { value: string } }) => {
      props.onChange(e.currentTarget.value);
    },
  };
  return (
    <div className="grid gap-1 text-sm">
      {props.inTable !== true && <label htmlFor={id}>{props.label}</label>}
      {rows === undefined ? (
        <input {...control} className={`${FIELD_CODE} w-full`} />
      ) : (
        <textarea {...control} rows={rows} className={`${FIELD_TEXTAREA} font-mono text-xs`} />
      )}
      {error !== undefined && (
        <p id={`${id}-error`} className="m-0 text-xs text-danger-text">
          {error}
        </p>
      )}
    </div>
  );
}

function SuiteEditor(props: {
  base: EvalSuite | null;
  onCancel: () => void;
  onSaved: (saved: EvalSuite) => void;
  /** Reads the suite again and reopens the editor on it; absent for a new suite. */
  onReload?: () => Promise<void>;
}): JSX.Element {
  // Held from the first read, so a later refetch can't move expectedVersion past what was edited.
  const [base] = useState(props.base);
  const ids = useId();
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [schema, setSchema] = useState(() =>
    JSON.stringify(base?.output_schema ?? { type: 'object' }, null, 2),
  );
  const [model, setModel] = useState(base?.model ?? '');
  const [rows, setRows] = useState<Row[]>(() => base?.cases.map(toRow) ?? [toRow()]);
  const [paste, setPaste] = useState('');
  const [pasteError, setPasteError] = useState<string | undefined>();
  const [tried, setTried] = useState(false);
  const [server, setServer] = useState<Errors>(NONE);
  const [reloading, setReloading] = useState(false);
  const save = useSaveEvalSuite();
  const conflict = save.error instanceof ApiError && save.error.status === 409;
  const undo = useUndoToast(`eval-suite-cases:${base?.name ?? 'new'}`);
  const { withdraw } = undo;
  useEffect(() => withdraw, [withdraw]);

  const result = check({ name, prompt, schema, model, rows }, base);
  const errors: Errors = tried ? new Map([...result.errors, ...server]) : server;
  // Any edit makes the api's last answer stale. Only a failed save is reset: resetting a pending
  // one would drop its onSuccess.
  const stale = () => {
    setServer(NONE);
    if (save.isError) save.reset();
  };
  const edit =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      stale();
      set(value);
    };
  const setRow = (key: string, patch: Partial<Row>) => {
    edit(setRows)(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };
  const fields = ['name', 'prompt', 'output_schema', 'model'].concat(
    rows.flatMap((_, i) => CASE_COLUMNS.map(([f]) => `cases.${String(i)}.${f}`)),
  );
  const general = [...errors].filter(
    ([path]) => !fields.some((f) => path === f || path.startsWith(`${f}.`)),
  );

  const remove = (index: number, gone: Row) => {
    edit(setRows)(rows.filter((r) => r.key !== gone.key));
    undo.offer({
      title: `Removed case ${gone.id === '' ? String(index + 1) : gone.id}`,
      label: VERBS.undo,
      undo: () => {
        stale();
        setRows((now) => [...now.slice(0, index), gone, ...now.slice(index)]);
        return Promise.resolve();
      },
      done: 'Case put back',
      refresh: [],
    });
  };

  const addPasted = () => {
    let value: unknown;
    try {
      value = JSON.parse(paste);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      setPasteError('Not valid JSON.');
      return;
    }
    if (!Array.isArray(value)) {
      setPasteError('Paste a JSON array of cases.');
      return;
    }
    const added: EvalCase[] = [];
    for (const [i, item] of value.entries()) {
      const one = EvalCaseCheck.safeParse(item);
      if (!one.success) {
        const issue = one.error.issues[0];
        const where = issue?.path.map(String).join('.') ?? '';
        const parts = [`Case ${String(i + 1)}`, where, issue?.message ?? 'not a case'];
        setPasteError(parts.filter((p) => p !== '').join(': '));
        return;
      }
      added.push(one.data);
    }
    edit(setRows)([...rows, ...added.map(toRow)]);
    setPaste('');
    setPasteError(undefined);
  };

  const submit = () => {
    setTried(true);
    if (result.body === null) return;
    const target = base?.name ?? name;
    save.mutate(
      { name: target, body: result.body },
      {
        onSuccess: props.onSaved,
        onError: (error) => {
          // A 409's detail is the latest version, which the conflict banner already covers.
          if (error instanceof ApiError && error.status !== 409) {
            setServer(new Map(error.details.map((d) => [d.path, d.message])));
          }
        },
      },
    );
  };

  const field = (
    key: string,
    label: string,
    value: string,
    set: (v: string) => void,
    lines?: number,
  ) => (
    <TextField
      id={`${ids}-${key}`}
      label={label}
      {...(lines === undefined ? {} : { rows: lines })}
      error={errorAt(errors, key)}
      value={value}
      onChange={edit(set)}
    />
  );

  return (
    <Panel
      titleId={`${ids}-title`}
      title={base === null ? 'New suite' : `Edit cases: ${base.name}`}
      flush
    >
      <form
        noValidate
        className="grid gap-3 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {base === null && field('name', 'Suite name', name, setName)}
        {base === null && field('prompt', 'Prompt', prompt, setPrompt, 4)}
        {field('model', 'Model (blank for the workers’ default)', model, setModel)}
        {field('output_schema', 'Output schema (JSON)', schema, setSchema, 6)}
        <Table caption="Cases" headers={[...CASE_COLUMNS.map((c) => c[1]), 'Remove']} cards>
          {rows.map((r, i) => (
            <tr role="row" key={r.key} className={CARD_ROW}>
              {CASE_COLUMNS.map(([f, label]) => (
                <td role="cell" key={f} data-label={label} className={CARD_CELL}>
                  <TextField
                    id={`${ids}-${r.key}-${f}`}
                    label={`Case ${String(i + 1)} ${f}`}
                    inTable
                    {...(f === 'id' ? {} : { rows: 2 })}
                    error={errorAt(errors, `cases.${String(i)}.${f}`)}
                    value={r[f]}
                    onChange={(v) => {
                      setRow(
                        r.key,
                        f === 'id' ? { id: v } : f === 'input' ? { input: v } : { expected: v },
                      );
                    }}
                  />
                </td>
              ))}
              <td role="cell" data-label="Remove" className={CARD_CELL}>
                <Button
                  variant="ghost"
                  onClick={() => {
                    remove(i, r);
                  }}
                >
                  Remove case {i + 1}
                </Button>
              </td>
            </tr>
          ))}
        </Table>
        <div>
          <Button
            variant="secondary"
            onClick={() => {
              edit(setRows)([...rows, toRow()]);
            }}
          >
            Add case
          </Button>
        </div>
        <TextField
          id={`${ids}-paste`}
          label="Paste cases (JSON)"
          rows={3}
          error={pasteError}
          value={paste}
          onChange={setPaste}
        />
        <div>
          <Button variant="secondary" onClick={addPasted}>
            Add pasted cases
          </Button>
        </div>
        {general.length > 0 && (
          <ul role="alert" className="m-0 pl-4 text-sm text-danger-text">
            {general.map(([path, message]) => (
              <li key={path}>{path === '' ? message : `${path}: ${message}`}</li>
            ))}
          </ul>
        )}
        {save.isError && <ErrorBanner error={save.error} />}
        {conflict && props.onReload !== undefined && (
          <div className="grid justify-items-start gap-2 text-sm">
            <p className="m-0">
              Someone saved this suite since you opened it. Reload suite to edit the newest version;
              your unsaved edits here are dropped.
            </p>
            <Button
              variant="secondary"
              disabled={reloading}
              onClick={() => {
                setReloading(true);
                void props.onReload?.().finally(() => {
                  setReloading(false);
                });
              }}
            >
              Reload suite
            </Button>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={props.onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={save.isPending}>
            Save version {(base?.version ?? 0) + 1}
          </Button>
        </div>
      </form>
    </Panel>
  );
}

/**
 * The suite editor (REQ-283, D-2976): what `POST /ai/eval-suites/{name}` takes, saved as the next
 * version. `name` null starts a new suite; an existing one is read in full first, for its cases.
 */
export function SuiteEditorPanel(props: {
  name: string | null;
  onCancel: () => void;
  onSaved: (saved: EvalSuite) => void;
}): JSX.Element {
  const { name, onCancel, onSaved } = props;
  if (name === null) return <SuiteEditor base={null} onCancel={onCancel} onSaved={onSaved} />;
  return <ExistingSuiteEditor name={name} onCancel={onCancel} onSaved={onSaved} />;
}

function ExistingSuiteEditor(props: {
  name: string;
  onCancel: () => void;
  onSaved: (saved: EvalSuite) => void;
}): JSX.Element {
  const suite = useEvalSuite(props.name);
  // Bumped by Reload suite: a new key remounts the editor on the version just read.
  const [loads, setLoads] = useState(0);
  if (suite.isPending) return <Loading />;
  if (suite.isError) {
    return (
      <ErrorBanner
        error={suite.error}
        {...retryUnlessRefused(suite.error, () => void suite.refetch())}
      />
    );
  }
  const reload = async () => {
    const read = await suite.refetch();
    if (read.isSuccess) setLoads((n) => n + 1);
  };
  return (
    <SuiteEditor
      key={loads}
      base={suite.data}
      onCancel={props.onCancel}
      onSaved={props.onSaved}
      onReload={reload}
    />
  );
}
