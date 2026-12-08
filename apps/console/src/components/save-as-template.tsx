import { useId, useRef, useState, type JSX } from 'react';
import type { TemplatePreview, Workflow } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { useFocusRequest } from '../hooks/use-focus-request.js';
import { useBootFlags, workspaceTemplatesEnabled } from '../hooks/use-profile.js';
import { useSaveWorkspaceTemplate, useTemplatePreview } from '../hooks/use-workspace-templates.js';
import { Button } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { FormDialog } from './form-dialog.js';

// The preview needs workflows:write: it runs up to 5 simulations (REQ-345).
const WRITERS: ReadonlySet<string> = new Set(['editor', 'admin', 'owner']);
// The contract's template id rule, kept here so the form can say so before a round trip.
const TEMPLATE_ID = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const TEMPLATE_ID_MAX = 64;

// The contract's WORKSPACE_TEMPLATES_MAX; the console may import contract types only.
const TEMPLATES_MAX = 100;

const CODE_MESSAGES: Readonly<Record<string, string>> = {
  template_exists: 'A template already has this id. Pick another.',
  template_needs_sample:
    'This workflow has no trigger sample the simulator can run. Save one in the builder’s Test panel first.',
  template_limit_reached: `This workspace has ${String(TEMPLATES_MAX)} templates, the most it can keep. Delete one first.`,
};

// Errors that mean the preview on screen is no longer what a save would store.
const PREVIEW_GONE: ReadonlySet<string> = new Set([
  'template_preview_stale',
  'template_exists',
  'template_needs_sample',
]);

const codeOf = (err: unknown): string | null => (err instanceof ApiError ? err.code : null);

/** A suggested id from the workflow's id: lower case words joined by -. */
function suggestedId(workflowId: string): string {
  const words = workflowId
    .toLowerCase()
    .replace(/^wf_/, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
  return words.join('-').slice(0, TEMPLATE_ID_MAX).replace(/-+$/, '');
}

function idProblem(id: string): string | null {
  if (id === '') return 'Give the template an id.';
  if (id.length > TEMPLATE_ID_MAX) return `Use at most ${String(TEMPLATE_ID_MAX)} characters.`;
  if (!TEMPLATE_ID.test(id)) return 'Use lower case letters and digits, words joined by - or _.';
  return null;
}

function PreviewSummary(props: { preview: TemplatePreview }): JSX.Element {
  const { preview } = props;
  const secrets = preview.changes.filter((c) => c.kind === 'secret_stripped');
  const replaced = preview.changes.filter((c) => c.kind === 'sample_anonymised');
  const { samples, fields } = preview.manifest;
  return (
    <div className="grid gap-3 text-sm">
      <section aria-labelledby="template-secrets" className="grid gap-1">
        <h3 id="template-secrets" className="m-0 text-sm">
          {secrets.length === 0
            ? 'No secrets to strip'
            : `${String(secrets.length)} ${secrets.length === 1 ? 'secret' : 'secrets'} stripped`}
        </h3>
        {secrets.length > 0 && (
          <ul className="m-0 grid gap-0.5 pl-4">
            {secrets.map((c) => (
              <li key={c.pointer}>
                <code className="break-all">{c.pointer}</code> becomes <code>[Redacted]</code>
              </li>
            ))}
          </ul>
        )}
        {fields.length > 0 && (
          <p className="m-0 text-fg-muted">
            Each stripped value becomes a field to fill in when the template is used.
          </p>
        )}
      </section>
      <section aria-labelledby="template-samples" className="grid gap-1">
        <h3 id="template-samples" className="m-0 text-sm">
          {`${String(samples.length)} ${samples.length === 1 ? 'sample' : 'samples'}, ${String(replaced.length)} ${replaced.length === 1 ? 'value' : 'values'} replaced`}
        </h3>
        <p className="m-0 text-fg-muted">
          Every text value in a sample becomes a placeholder of the same shape, such as
          user1@example.com. Keys, numbers and yes or no values stay.
        </p>
        <ul className="m-0 grid gap-0.5 pl-4">
          {samples.map((s) => {
            const n = replaced.filter((c) => c.sample === s.name).length;
            return (
              <li key={s.name}>
                {s.name}: {String(n)} {n === 1 ? 'value' : 'values'} replaced, ends{' '}
                {s.expected_status}
              </li>
            );
          })}
        </ul>
      </section>
      {preview.left_out.length > 0 && (
        <section aria-labelledby="template-left-out" className="grid gap-1">
          <h3 id="template-left-out" className="m-0 text-sm">
            Left out
          </h3>
          <ul className="m-0 grid gap-0.5 pl-4">
            {preview.left_out.map((l) => (
              <li key={l.sample}>
                {l.sample}: {l.reason}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/**
 * Save as template (REQ-345): pick an id and name, look at exactly what will be saved (secrets
 * stripped, sample values replaced), then confirm. The save sends the preview's hash, so a
 * workflow changed in between is refused and previewed again rather than saved unseen.
 */
export function SaveAsTemplate(props: { workflow: Workflow }): JSX.Element | null {
  const { workflow } = props;
  const boot = useBootFlags();
  const role = useWorkspaceRole();
  const preview = useTemplatePreview(workflow.id);
  const save = useSaveWorkspaceTemplate();
  const [open, setOpen] = useState(false);
  const [templateId, setTemplateId] = useState(() => suggestedId(workflow.id));
  const [name, setName] = useState(workflow.name);
  const [shown, setShown] = useState<TemplatePreview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // A failure with no plain message of its own shows as the api's error.
  const [failure, setFailure] = useState<unknown>(null);
  const [idError, setIdError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [closedBySave, setClosedBySave] = useState(false);
  const status = useRef<HTMLParagraphElement>(null);
  const focus = useFocusRequest(!save.isPending && !preview.isPending);
  const idField = useRef<HTMLInputElement>(null);
  const idInput = useId();
  const nameInput = useId();
  const idHelp = useId();
  const idErrorId = useId();

  if (!workspaceTemplatesEnabled(boot) || role === null || !WRITERS.has(role)) return null;

  const close = (): void => {
    setOpen(false);
    setShown(null);
    setProblem(null);
    setFailure(null);
    setIdError(null);
    preview.reset();
    save.reset();
  };

  const explain = (err: unknown): void => {
    const code = codeOf(err);
    if (code === 'template_exists') {
      setIdError(CODE_MESSAGES.template_exists ?? null);
      focus(idField);
    } else if (code === 'template_preview_stale') {
      setProblem(
        'The workflow changed after this preview. Preview it again to see what would be saved now.',
      );
    } else {
      const known = code === null ? undefined : CODE_MESSAGES[code];
      if (known === undefined) setFailure(err);
      else setProblem(known);
    }
  };

  const runPreview = (): void => {
    const bad = idProblem(templateId);
    setIdError(bad);
    if (bad !== null) return;
    setProblem(null);
    setFailure(null);
    const trimmed = name.trim();
    preview.mutate(
      { template_id: templateId, ...(trimmed === '' ? {} : { name: trimmed }) },
      {
        onSuccess: (p) => {
          setShown(p);
        },
        onError: explain,
      },
    );
  };

  const confirm = (): void => {
    if (shown === null) return;
    setProblem(null);
    setFailure(null);
    const trimmed = name.trim();
    save.mutate(
      {
        workflow_id: workflow.id,
        template_id: templateId,
        preview_sha256: shown.preview_sha256,
        ...(trimmed === '' ? {} : { name: trimmed }),
      },
      {
        onSuccess: (t) => {
          setClosedBySave(true);
          close();
          setSaved(t.id);
          focus(status);
        },
        onError: (err) => {
          const code = codeOf(err);
          // Only these make the shown preview wrong; a busy or failed save keeps it to retry.
          if (code !== null && PREVIEW_GONE.has(code)) setShown(null);
          explain(err);
        },
      },
    );
  };

  return (
    <section aria-labelledby="workflow-template-title" className="grid gap-2">
      <h2 id="workflow-template-title">Template</h2>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="secondary"
          onClick={() => {
            setSaved(null);
            setClosedBySave(false);
            setOpen(true);
          }}
        >
          Save as template…
        </Button>
        <p ref={status} tabIndex={-1} role="status" className="m-0 text-sm">
          {saved === null ? '' : `Saved as template ${saved}. Only this workspace sees it.`}
        </p>
      </div>
      <FormDialog
        open={open}
        returnFocus={!closedBySave}
        title={
          shown === null
            ? 'Save as template'
            : `Save “${shown.manifest.definition.name}” as a template?`
        }
        description={
          shown === null
            ? 'A template only this workspace sees. First you see exactly what would be saved: secrets stripped and sample values replaced.'
            : 'This is exactly what will be saved. Nothing is saved until you confirm.'
        }
        submit={
          shown === null
            ? preview.isPending
              ? 'Previewing...'
              : 'Preview'
            : save.isPending
              ? 'Saving...'
              : 'Save template'
        }
        submitDisabled={preview.isPending || save.isPending}
        onCancel={() => {
          // A save in flight may still land; closing now would hide its outcome.
          if (!save.isPending) close();
        }}
        onSubmit={shown === null ? runPreview : confirm}
      >
        {shown === null ? (
          <div className="grid gap-3 text-sm">
            <label htmlFor={idInput} className="grid gap-1">
              Template id
              <input
                ref={idField}
                id={idInput}
                value={templateId}
                maxLength={TEMPLATE_ID_MAX}
                aria-invalid={idError !== null}
                aria-describedby={idError === null ? idHelp : `${idHelp} ${idErrorId}`}
                onChange={(e) => {
                  setTemplateId(e.target.value);
                  setIdError(null);
                }}
                className="rounded-control border border-border px-2 py-1 font-mono"
              />
            </label>
            <p id={idHelp} className="m-0 -mt-2 text-fg-muted">
              Lower case words joined by - or _.
            </p>
            {idError !== null && (
              <p id={idErrorId} className="m-0 text-danger-text">
                {idError}
              </p>
            )}
            <label htmlFor={nameInput} className="grid gap-1">
              Name
              <input
                id={nameInput}
                value={name}
                maxLength={200}
                onChange={(e) => {
                  setName(e.target.value);
                }}
                className="rounded-control border border-border px-2 py-1"
              />
            </label>
          </div>
        ) : (
          <PreviewSummary preview={shown} />
        )}
        {problem !== null && (
          <p role="alert" className="m-0 text-sm text-danger-text">
            {problem}
          </p>
        )}
        {failure !== null && <ErrorBanner error={failure} />}
      </FormDialog>
    </section>
  );
}
