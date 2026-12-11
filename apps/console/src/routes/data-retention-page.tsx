import { useState, type SubmitEvent, type JSX } from 'react';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import {
  RetentionSettings,
  SubjectErasureRequest,
  useRetention,
  useRetentionWrites,
} from '../hooks/use-retention.js';
import { SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';
import { Panel } from '../components/panel.js';

type WriteAccess = () => Promise<boolean>;

function RetentionForm({
  days,
  verifyWriteAccess,
}: {
  days: number | null;
  verifyWriteAccess: WriteAccess;
}): JSX.Element {
  const { save: saveRetention } = useRetentionWrites();
  const [draft, setDraft] = useState<{ retainForever: boolean; input: string }>();
  const retainForever = draft?.retainForever ?? days === null;
  const input = draft?.input ?? (days === null ? '' : String(days));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const setting = RetentionSettings.safeParse({
    run_retention_days: retainForever ? null : Number(input),
  });

  async function save(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving || !setting.success) return;
    setSaving(true);
    setError(undefined);
    try {
      if (await verifyWriteAccess()) {
        await saveRetention(setting.data);
        setDraft(undefined);
      }
    } catch (cause) {
      setError(cause);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <p role="status" className="m-0">
        Current retention <strong>{days === null ? 'Indefinitely' : `${String(days)} days`}</strong>
      </p>
      <form
        onSubmit={(event) => {
          void save(event);
        }}
      >
        <fieldset disabled={saving} className="m-0 grid min-w-0 gap-2 border-0 p-0">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={retainForever}
              onChange={(event) => {
                setDraft({ retainForever: event.target.checked, input });
              }}
            />
            Keep finished runs indefinitely
          </label>
          <label className={SETTINGS_LABEL}>
            Retention days
            <input
              type="number"
              min={1}
              max={3650}
              step={1}
              required
              className={SETTINGS_INPUT}
              disabled={retainForever}
              value={input}
              onChange={(event) => {
                setDraft({ retainForever, input: event.target.value });
              }}
            />
          </label>
          <Button
            type="submit"
            className="justify-self-start"
            disabled={!setting.success || setting.data.run_retention_days === days}
          >
            {saving ? 'Saving…' : 'Save retention'}
          </Button>
        </fieldset>
        {error !== undefined && <ErrorBanner error={error} />}
      </form>
    </>
  );
}

function ErasureForm({
  kind,
  verifyWriteAccess,
}: {
  kind: 'run' | 'subject';
  verifyWriteAccess: WriteAccess;
}): JSX.Element {
  const writes = useRetentionWrites();
  const [target, setTarget] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [result, setResult] = useState<{
    message: string;
    batch?: { held: number; live: number; more: boolean };
  }>();
  const batch = result?.batch;
  const run = kind === 'run';
  const runId = target.trim();
  const subject = SubjectErasureRequest.safeParse({ subject: target, confirm: true });
  const ready = confirmation === 'ERASE' && (run ? runId !== '' : subject.success);
  const titleId = `erase-${kind}-title`;
  const detailsId = `erase-${kind}-details`;

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (pending || !ready) return;
    setPending(true);
    setConfirmation('');
    setResult(undefined);
    setError(undefined);
    try {
      if (!(await verifyWriteAccess())) return;
      if (run) {
        const erased = await writes.eraseRun(runId);
        setResult({ message: `Run ${erased.run_id} was erased.` });
        setTarget('');
      } else if (subject.success) {
        const { erased, held, live, more } = await writes.eraseSubject(subject.data);
        setResult({
          message: `Erased: ${String(erased)}. Held: ${String(held)}. Live: ${String(live)}.`,
          batch: { held, live, more },
        });
        if (!more && held === 0 && live === 0) setTarget('');
      }
      writes.forgetErased();
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  return (
    <Panel titleId={titleId} title={run ? 'Erase by run ID' : 'Erase by subject'}>
      <form
        onSubmit={(event) => {
          void submit(event);
        }}
        className="grid gap-2"
        aria-labelledby={titleId}
      >
        <p className="m-0" id={detailsId}>
          {run
            ? 'Permanently delete one finished run, including its steps and approvals.'
            : 'Permanently delete finished runs, their steps and approvals when stored data contains the subject. Matching ignores case. Use a specific identifier, such as an email address or customer ID, with at least three characters.'}
        </p>
        <fieldset disabled={pending} className="m-0 grid min-w-0 gap-2 border-0 p-0">
          <label className={SETTINGS_LABEL}>
            {run ? 'Run ID' : 'Subject'}
            <input
              required
              autoComplete="off"
              spellCheck={false}
              className={SETTINGS_INPUT}
              aria-describedby={detailsId}
              value={target}
              onChange={(event) => {
                setTarget(event.target.value);
                setConfirmation('');
                setResult(undefined);
                setError(undefined);
              }}
            />
          </label>
          <label className={SETTINGS_LABEL}>
            Type ERASE to confirm
            <input
              required
              autoComplete="off"
              spellCheck={false}
              className={SETTINGS_INPUT}
              value={confirmation}
              onChange={(event) => {
                setConfirmation(event.target.value);
              }}
            />
          </label>
          <Button
            type="submit"
            variant="destructive"
            className="justify-self-start"
            disabled={!ready}
          >
            {run ? 'Erase run' : 'Erase matching runs'}
          </Button>
        </fieldset>
        <div role="status" className="wrap-anywhere">
          {pending && 'Erasing…'}
          {result !== undefined && <p className="m-0">{result.message}</p>}
          {batch?.more === true && <p className="m-0">Confirm again to erase the next batch.</p>}
          {batch !== undefined && batch.held > 0 && (
            <p className="m-0">Retry held runs after they’re released.</p>
          )}
          {batch !== undefined && batch.live > 0 && (
            <p className="m-0">Retry live runs after they finish.</p>
          )}
          {batch !== undefined && !batch.more && batch.held === 0 && batch.live === 0 && (
            <p className="m-0">No further batches indicated.</p>
          )}
        </div>
        {error !== undefined && <ErrorBanner error={error} />}
      </form>
    </Panel>
  );
}

export function DataRetentionPage({
  verifyWriteAccess,
}: {
  verifyWriteAccess: WriteAccess;
}): JSX.Element {
  const retention = useRetention();

  return (
    <>
      <Panel titleId="retention-title" title="Run retention">
        <p className="m-0">
          The purge permanently deletes finished runs older than the retention setting, along with
          their steps and approvals.
        </p>
        {retention.isPending && <Loading />}
        {retention.isError && (
          <ErrorBanner
            error={retention.error}
            onRetry={() => {
              void retention.refetch();
            }}
          />
        )}
        {retention.isSuccess && (
          <RetentionForm
            days={retention.data.run_retention_days}
            verifyWriteAccess={verifyWriteAccess}
          />
        )}
      </Panel>
      <ErasureForm kind="run" verifyWriteAccess={verifyWriteAccess} />
      <ErasureForm kind="subject" verifyWriteAccess={verifyWriteAccess} />
    </>
  );
}
