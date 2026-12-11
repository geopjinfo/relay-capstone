import { useEffect, useId, useRef, useState, type JSX } from 'react';
import type { CatalogNode } from '@relay/contract';
import { Button } from '../components/button.js';
import { AskAiComposer, type AnswerRename } from './ask-ai-composer.js';
import { ApprovalHelp, type ApprovalData } from './approval-form.js';
import { CodeEditor, type CodeRun } from './code-editor.js';
import { ConditionForm, type ConditionData } from './condition-form.js';
import { DataPicker } from './data-picker.js';
import type { DataSource, RefState } from './data-sources.js';
import type { NodeDef } from './edits.js';
import type { Issue } from './issues.js';
import { AuthChooser } from './auth-chooser.js';
import {
  authOptions,
  groupValue,
  operationForm,
  pinIn,
  scalarFrom,
  withGroupValue,
  type AuthOperation,
  type OperationField,
} from './call-operation.js';
import { withHttpRequestChecks, withHttpRequestExtras } from './http-request-params.js';
import { OperationPicker, PIN_PARAMS } from './operation-picker.js';
import { useConnectionCatalog } from './use-idempotency.js';
import { usePinnedOperation } from './use-operations.js';
import {
  displayText,
  DURATION_UNITS,
  durationParts,
  formFields,
  parseField,
  unlistedParams,
  type DurationUnit,
  type FormField,
} from './param-form.js';
import { plainText } from '@relay/contract/narrate';
import { TemplateChips } from './template-chips.js';
import { insertRef, removeRef, type TemplatePart } from './template-parts.js';
import { FIELD_INPUT } from '../components/field.js';

type RefPart = Extract<TemplatePart, { kind: 'ref' }>;

/** What a templatable field needs for "Insert data…" and its chips (REQ-319). */
export interface FieldData {
  readonly sources: readonly DataSource[];
  readonly label: (part: RefPart) => string;
  readonly state: (part: RefPart) => RefState;
  /** Called when a picker opens, so example values are read only once someone needs them. */
  readonly onOpen?: () => void;
  /** Said in the picker when the example values didn't load. */
  readonly notice?: string;
}

/** The longest plain step name the layout sidecar keeps (`WorkflowUiNode.label`). */
export const STEP_NAME_MAX = 120;

// Kinds whose text can hold a `{{...}}`; a select or number never does. JSON gets chips but no
// "Insert data…": a reference dropped outside a JSON string would break the object.
const TEMPLATED = new Set<FormField['kind']>(['text', 'textarea', 'json']);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const AI_PARAMS: ReadonlySet<string> = new Set(['prompt', 'output_schema']);
const CONDITION_PARAMS: ReadonlySet<string> = new Set(['left', 'op', 'right']);
// Drawn per property from the pinned operation once it loads (REQ-494).
const OPERATION_PARAMS: ReadonlySet<string> = new Set(['path', 'query', 'header', 'auth']);

/**
 * Whether the credentials chooser shows everything in `auth`: only when it draws selects and
 * every header there is one an alternative needs. Otherwise the plain JSON field stays, so a
 * value set some other way can still be seen and cleared.
 */
function chooserCovers(operation: AuthOperation, auth: unknown, connectionsOn: boolean): boolean {
  const options = authOptions(operation);
  if (auth === undefined) return true;
  if (options.kind !== 'choices' || !connectionsOn) return false;
  if (typeof auth !== 'object' || auth === null || Array.isArray(auth)) return false;
  const headers = new Set(options.alternatives.flat().map((n) => n.header.toLowerCase()));
  const seen = new Set<string>();
  // Each header once, holding a connection reference, else the selects can't show it.
  return Object.entries(auth).every(([k, v]) => {
    const lower = k.toLowerCase();
    const fresh = !seen.has(lower);
    seen.add(lower);
    const isRef =
      typeof v === 'object' && v !== null && typeof Reflect.get(v, '$connection') === 'string';
    return fresh && headers.has(lower) && isRef;
  });
}
const GROUP_LABEL = { path: 'Path', query: 'Query', header: 'Header' } as const;

function operationField(f: OperationField): FormField {
  return {
    key: `${f.group}.${f.name}`,
    label: plainText(`${GROUP_LABEL[f.group]}: ${f.name}`),
    kind: f.options.length > 0 ? 'select' : f.type === 'json' ? 'json' : 'text',
    required: f.required,
    options: f.options.map((v) => ({ value: v, label: plainText(v) })),
    ...(f.description === undefined ? {} : { help: plainText(f.description) }),
  };
}

function IssueNotes(props: { issues: readonly Issue[] }): JSX.Element | null {
  if (props.issues.length === 0) return null;
  return (
    <ul className="m-0 grid gap-0.5 pl-4 text-xs">
      {props.issues.map((i) => (
        <li key={i.key} className={i.severity === 'error' ? 'text-danger-text' : ''}>
          {`${i.severity === 'error' ? 'To fix' : 'To check'}: ${i.message}`}
        </li>
      ))}
    </ul>
  );
}

function initial(field: FormField, value: unknown): { text: string; unit: DurationUnit } {
  if (field.kind !== 'duration') return { text: displayText(field, value), unit: 'minutes' };
  const { amount, unit } = durationParts(value);
  return { text: amount, unit };
}

/**
 * One generated field. What's typed stays here, so a half-typed number isn't lost; each valid
 * value goes straight into the definition, and an undo that changes the value resets the text.
 */
export function Field(props: {
  field: FormField;
  value: unknown;
  onChange: (value: unknown) => void;
  onLeave: () => void;
  /** What the last check found on this param (REQ-323). */
  issues: readonly Issue[];
  /** Set for a templatable text or JSON field only. */
  data?: FieldData;
  /** Turns a parsed value into the one stored, so the typed text survives the conversion. */
  convert?: (value: unknown) => unknown;
}): JSX.Element {
  const { field, value, issues, data } = props;
  const [local, setLocal] = useState(() => ({ value, ...initial(field, value) }));
  const shown = same(local.value, value) ? local : { value, ...initial(field, value) };
  if (shown !== local) setLocal(shown);
  const parsed = parseField(field, shown.text, shown.unit);
  const id = useId();
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const issuesId = `${id}-issues`;
  const describedBy =
    [
      field.help === undefined ? '' : helpId,
      parsed.ok ? '' : errorId,
      issues.length === 0 ? '' : issuesId,
    ]
      .join(' ')
      .trim() || undefined;

  const change = (text: string, unit: DurationUnit = shown.unit): void => {
    const parsed = parseField(field, text, unit);
    const next =
      parsed.ok && props.convert !== undefined
        ? { ok: true as const, value: props.convert(parsed.value) }
        : parsed;
    const committed = next.ok && !same(next.value, value) ? next.value : value;
    setLocal({ value: committed, text, unit });
    if (next.ok && !same(next.value, value)) props.onChange(next.value);
  };
  // The picker takes focus, so the selection it replaces is kept from when it opened.
  const box = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const keep = (el: HTMLInputElement | HTMLTextAreaElement | null): void => {
    box.current = el;
  };
  const [picking, setPicking] = useState<{ start: number; end: number } | null>(null);
  // Cancel goes back to the button; an insert puts focus in the field, after the data.
  const [back, setBack] = useState(true);
  const [caret, setCaret] = useState<{ at: number; n: number } | null>(null);
  useEffect(() => {
    if (caret === null) return;
    box.current?.focus();
    box.current?.setSelectionRange(caret.at, caret.at);
  }, [caret]);
  // Inserting or removing data is its own undo step. Typing before it already ended, since
  // reaching the button or chip took focus out of the field; the round ends again after it.
  const replace = (text: string, at: number): void => {
    change(text);
    props.onLeave();
    setCaret((c) => ({ at, n: (c?.n ?? 0) + 1 }));
  };
  const common = {
    id,
    'aria-invalid': !parsed.ok || issues.some((i) => i.severity === 'error'),
    'aria-required': field.required,
    'aria-describedby': describedBy,
    onBlur: props.onLeave,
  };

  let input: JSX.Element;
  switch (field.kind) {
    case 'select':
      input = (
        <select
          {...common}
          value={shown.text}
          onChange={(e) => {
            change(e.target.value);
          }}
          className={FIELD_INPUT}
        >
          <option value="">{field.required ? 'Pick one' : 'Not set'}</option>
          {field.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
      break;
    case 'textarea':
    case 'json':
      input = (
        <textarea
          {...common}
          ref={keep}
          rows={field.kind === 'json' ? 5 : 4}
          value={shown.text}
          placeholder={field.placeholder}
          spellCheck={field.kind !== 'json'}
          onChange={(e) => {
            change(e.target.value);
          }}
          className={`${FIELD_INPUT}${field.kind === 'json' ? ' font-mono text-xs' : ''}`}
        />
      );
      break;
    case 'duration':
      input = (
        <span className="flex gap-2">
          <input
            {...common}
            inputMode="decimal"
            value={shown.text}
            onChange={(e) => {
              change(e.target.value);
            }}
            className={FIELD_INPUT}
          />
          <select
            aria-label={`Unit for ${field.label}`}
            value={shown.unit}
            onChange={(e) => {
              const unit = DURATION_UNITS.find((u) => u.unit === e.target.value)?.unit;
              if (unit !== undefined) change(shown.text, unit);
            }}
            className="rounded-control border px-2 py-1"
          >
            {DURATION_UNITS.map((u) => (
              <option key={u.unit} value={u.unit}>
                {u.unit}
              </option>
            ))}
          </select>
        </span>
      );
      break;
    case 'currency':
      input = (
        <span className="flex items-center gap-1">
          <span aria-hidden="true">$</span>
          <input
            {...common}
            inputMode="decimal"
            value={shown.text}
            placeholder={field.placeholder ?? '0.00'}
            onChange={(e) => {
              change(e.target.value);
            }}
            className={FIELD_INPUT}
          />
        </span>
      );
      break;
    case 'number':
    case 'text':
      input = (
        <input
          {...common}
          ref={keep}
          inputMode={field.kind === 'number' ? 'decimal' : undefined}
          value={shown.text}
          placeholder={field.placeholder}
          onChange={(e) => {
            change(e.target.value);
          }}
          className={FIELD_INPUT}
        />
      );
  }
  return (
    <div className="grid gap-1 text-sm">
      <label htmlFor={id} className="font-medium">
        {field.label}
        {field.required && (
          <span aria-hidden="true" className="text-fg-muted">
            {' '}
            (required)
          </span>
        )}
      </label>
      {input}
      {data !== undefined && (
        <>
          <TemplateChips
            field={field.label}
            text={shown.text}
            label={data.label}
            state={data.state}
            onRemove={(part) => {
              replace(removeRef(shown.text, part), part.start);
            }}
          />
          {field.kind !== 'json' && (
            <Button
              variant="secondary"
              className="justify-self-start px-2! py-0.5! text-xs"
              onClick={() => {
                const el = box.current;
                const end = shown.text.length;
                setBack(true);
                data.onOpen?.();
                setPicking({ start: el?.selectionStart ?? end, end: el?.selectionEnd ?? end });
              }}
            >
              {/* The space sits outside the span: a name trims one at the start of an element. */}
              Insert data <span className="sr-only">{`into ${field.label}`}</span>…
            </Button>
          )}
          <DataPicker
            open={picking !== null}
            field={field.label}
            sources={data.sources}
            {...(data.notice === undefined ? {} : { notice: data.notice })}
            returnFocus={back}
            onCancel={() => {
              setPicking(null);
            }}
            onPick={(path) => {
              const at = picking ?? { start: shown.text.length, end: shown.text.length };
              setBack(false);
              setPicking(null);
              const next = insertRef(shown.text, at.start, at.end, path);
              replace(next.text, next.caret);
            }}
          />
        </>
      )}
      {field.help !== undefined && (
        <p id={helpId} className="m-0 text-xs text-fg-muted">
          {field.help}
        </p>
      )}
      {!parsed.ok && (
        <p id={errorId} className="m-0 text-xs text-danger-text">
          {parsed.message}
        </p>
      )}
      {issues.length > 0 && (
        <ul id={issuesId} className="m-0 grid gap-0.5 pl-4 text-xs">
          {issues.map((i) => (
            <li key={i.key} className={i.severity === 'error' ? 'text-danger-text' : ''}>
              {`${i.severity === 'error' ? 'To fix' : 'To check'}: ${i.message}`}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export type CatalogEntry =
  | { readonly state: 'loading' | 'error' }
  | { readonly state: 'ready'; readonly node: CatalogNode | undefined };

/**
 * The selected step's settings (REQ-318): its plain name, kept apart from the id templates use,
 * then a form generated from the catalog's `params_schema` and overlay.
 */
export function StepForm(props: {
  node: NodeDef;
  catalog: CatalogEntry;
  name: string;
  onName: (name: string) => void;
  onParam: (key: string, value: unknown) => void;
  onLeave: () => void;
  /** The last check's findings on this step, by param (REQ-323); the editor lists them all with fixes (REQ-516). */
  issues?: { fields: ReadonlyMap<string, readonly Issue[]> };
  /** What this step can read, for its templatable fields (REQ-319). */
  data?: FieldData;
  /** An AI answer or choice renamed with its new schema, as one edit (REQ-321). */
  onRename?: (rename: AnswerRename, schema: Record<string, unknown>) => void;
  /** A condition's choices, numeric checks and branch names, for the sentence form (REQ-320). */
  condition?: ConditionData;
  /** What an approval's message is missing and where the run goes next (REQ-322). */
  approval?: ApprovalData;
  /** A code step's last sample run and how to start one (REQ-498). */
  codeRun?: CodeRun;
  /** Every param replaced as one edit from the latest params, for picking an operation (REQ-494). */
  onParams?: (
    update: (params: Readonly<Record<string, unknown>> | undefined) => Record<string, unknown>,
  ) => void;
}): JSX.Element {
  const { node, catalog } = props;
  const nameId = useId();
  // Production with connections on only; elsewhere the api refuses these params (REQ-465).
  const connections = useConnectionCatalog();
  const entry =
    catalog.state === 'ready' && catalog.node !== undefined
      ? withHttpRequestExtras(catalog.node, connections.on)
      : undefined;
  const fields = entry === undefined ? [] : withHttpRequestChecks(entry, formFields(entry));
  const unlisted = entry === undefined ? [] : unlistedParams(entry, node.params);
  // Read defensively, like the rest of the catalog: an older api may not send the list.
  const listed: unknown = entry?.templatable;
  const templatable = Array.isArray(listed) ? listed : [];
  const fieldFor = (field: FormField, quiet = false): JSX.Element => (
    <Field
      key={`${node.id}:${field.key}`}
      field={field}
      value={node.params?.[field.key]}
      onChange={(value) => {
        props.onParam(field.key, value);
      }}
      onLeave={props.onLeave}
      issues={quiet ? [] : (props.issues?.fields.get(field.key) ?? [])}
      {...(props.data !== undefined && templatable.includes(field.key) && TEMPLATED.has(field.kind)
        ? { data: props.data }
        : {})}
    />
  );
  // The composer takes over an AI step's prompt and schema when the catalog lists both (REQ-321).
  const composed =
    node.type === 'ai' &&
    props.onRename !== undefined &&
    [...AI_PARAMS].every((k) => fields.some((f) => f.key === k));
  // A condition reads as a sentence when the catalog lists its three params (REQ-320).
  const sentence =
    node.type === 'condition' &&
    props.condition !== undefined &&
    [...CONDITION_PARAMS].every((k) => fields.some((f) => f.key === k));
  // An imported operation's pin is chosen in the picker, never typed (REQ-494).
  const pinned = usePinnedOperation(node.type === 'call_operation' ? pinIn(node.params) : null);
  const picked =
    node.type === 'call_operation' && props.onParams !== undefined && entry !== undefined;
  // Until the operation loads, or when it can't, the plain JSON fields stay.
  const opForm =
    picked && pinned.data !== undefined ? operationForm(pinned.data.params_schema) : null;
  const authDrawn =
    pinned.data !== undefined && chooserCovers(pinned.data, node.params?.['auth'], connections.on);
  const conditionField = (key: string, label?: string): JSX.Element | null => {
    const field = fields.find((f) => f.key === key);
    if (field === undefined) return null;
    return fieldFor(label === undefined ? field : { ...field, label });
  };
  // Its findings show once, under the composer, whichever way each part is drawn.
  const aiField = (key: string): JSX.Element | null => {
    const field = fields.find((f) => f.key === key);
    return field === undefined ? null : fieldFor(field, true);
  };
  return (
    <section aria-labelledby={`${nameId}-title`} className="grid gap-3">
      <h3 id={`${nameId}-title`} className="m-0 text-sm">
        {entry?.ui?.name === undefined ? 'Settings' : `Settings: ${entry.ui.name}`}
      </h3>
      <div className="grid gap-1 text-sm">
        <label htmlFor={nameId} className="font-medium">
          Name
        </label>
        <input
          id={nameId}
          value={props.name}
          maxLength={STEP_NAME_MAX}
          placeholder={entry?.ui?.name}
          aria-describedby={`${nameId}-help`}
          onChange={(e) => {
            props.onName(e.target.value);
          }}
          className={FIELD_INPUT}
        />
        <p id={`${nameId}-help`} className="m-0 text-xs text-fg-muted">
          {'A plain name shown on the card. Templates keep using the ID: '}
          <code>{node.id}</code>
        </p>
      </div>
      {catalog.state === 'loading' && <p className="m-0 text-sm">Loading this step’s settings…</p>}
      {catalog.state === 'error' && (
        <p className="m-0 text-sm">
          This step’s settings didn’t load. Reload the page to try again.
        </p>
      )}
      {catalog.state === 'ready' && entry === undefined && (
        <p className="m-0 text-sm">
          {`The catalog has no ${node.type} step, so its settings can't be shown here.`}
        </p>
      )}
      {picked && props.onParams !== undefined && (
        <OperationPicker
          key={node.id}
          params={node.params}
          onPick={(update) => {
            props.onParams?.(update);
          }}
        />
      )}
      {picked && (
        <IssueNotes issues={[...PIN_PARAMS].flatMap((k) => props.issues?.fields.get(k) ?? [])} />
      )}
      {opForm?.fields.map((f) => {
        const field = operationField(f);
        return (
          <Field
            key={`${node.id}:${field.key}`}
            field={field}
            value={groupValue(node.params, f.group, f.name)}
            convert={(value) => scalarFrom(f, value)}
            onChange={(value) => {
              props.onParam(
                f.group,
                withGroupValue(node.params?.[f.group], f.name, value, f.group === 'header'),
              );
            }}
            onLeave={props.onLeave}
            issues={[]}
            {...(props.data !== undefined && TEMPLATED.has(field.kind) ? { data: props.data } : {})}
          />
        );
      })}
      {opForm !== null && (
        <IssueNotes
          issues={['path', 'query', 'header'].flatMap((k) => props.issues?.fields.get(k) ?? [])}
        />
      )}
      {opForm !== null && pinned.data !== undefined && (
        <AuthChooser
          key={`${node.id}:auth:${pinned.data.integration}:${pinned.data.id}:${String(pinned.data.version)}`}
          connectionsLoaded={connections.loaded}
          operation={pinned.data}
          auth={node.params?.['auth']}
          connectionsOn={connections.on}
          connections={connections.connections}
          onAuth={(auth) => {
            props.onParam('auth', auth);
          }}
          onLeave={props.onLeave}
        />
      )}
      {opForm !== null && <IssueNotes issues={props.issues?.fields.get('auth') ?? []} />}
      {fields
        .filter(
          (f) =>
            (!composed || !AI_PARAMS.has(f.key)) &&
            (!sentence || !CONDITION_PARAMS.has(f.key)) &&
            (!picked || !PIN_PARAMS.has(f.key)) &&
            (opForm === null || !OPERATION_PARAMS.has(f.key) || (f.key === 'auth' && !authDrawn)) &&
            // A body on an operation that takes none would only be refused at publish.
            (opForm?.body !== null || f.key !== 'body' || node.params?.['body'] !== undefined),
        )
        .map((f) =>
          // A code step's source gets the code editor (REQ-498); the rest stay generic fields.
          node.type === 'code' && f.key === 'source' ? (
            <CodeEditor
              key={`${node.id}:source`}
              node={node}
              sources={props.data?.sources ?? []}
              issues={props.issues?.fields.get('source') ?? []}
              {...(props.codeRun === undefined ? {} : { run: props.codeRun })}
              onParam={props.onParam}
              onLeave={props.onLeave}
            />
          ) : (
            fieldFor(f)
          ),
        )}
      {sentence && props.condition !== undefined && (
        <ConditionForm
          key={node.id}
          data={props.condition}
          right={typeof node.params?.['right'] === 'string' ? node.params['right'] : ''}
          leftField={conditionField('left')}
          opField={conditionField('op')}
          rightField={conditionField(
            'right',
            props.condition.choices === null ? undefined : 'Other value',
          )}
          onRight={(value) => {
            props.onParam('right', value);
          }}
          onLeave={props.onLeave}
        />
      )}
      {composed && props.onRename !== undefined && (
        <AskAiComposer
          key={node.id}
          node={node}
          {...(props.data === undefined ? {} : { data: props.data })}
          onParam={props.onParam}
          onRename={props.onRename}
          onLeave={props.onLeave}
          customPrompt={aiField('prompt')}
          customSchema={aiField('output_schema')}
          notes={
            <IssueNotes issues={[...AI_PARAMS].flatMap((k) => props.issues?.fields.get(k) ?? [])} />
          }
        />
      )}
      {node.type === 'approval' &&
        props.approval !== undefined &&
        fields.some((f) => f.key === 'message') &&
        (node.params?.['message'] === undefined || typeof node.params['message'] === 'string') && (
          <ApprovalHelp
            message={typeof node.params?.['message'] === 'string' ? node.params['message'] : ''}
            approval={props.approval}
            {...(props.data === undefined ? {} : { data: props.data })}
            onMessage={(message) => {
              props.onParam('message', message);
            }}
            onLeave={props.onLeave}
          />
        )}
      {unlisted.length > 0 && (
        <p className="m-0 text-sm text-danger-text">
          {`Publish refuses settings the catalog doesn't list for this step: ${unlisted.join(', ')}.`}
        </p>
      )}
    </section>
  );
}
