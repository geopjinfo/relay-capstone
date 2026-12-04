import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent, type JSX } from 'react';
import { useApi } from '../api/api-context.js';
import {
  eraseRun,
  eraseSubject,
  getRetention,
  putRetention,
  RetentionSettings,
  SubjectErasureRequest,
} from '../api/retention.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { queryKeys } from '../hooks/query-keys.js';
import { SETTINGS_CARD, SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';

type WriteAccess = () => Promise<boolean>;

function RetentionForm({
  days,
  verifyWriteAccess,
}: {
  days: number | null;
  verifyWriteAccess: WriteAccess;
}): JSX.Element {
  const { client } = useApi();
  const cache = useQueryClient();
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
        const saved = await putRetention(client, setting.data);
        await cache.cancelQueries({ queryKey: queryKeys.retention() });
        cache.setQueryData(queryKeys.retention(), saved);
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
  const { client } = useApi();
  const cache = useQueryClient();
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
        const erased = await eraseRun(client, runId);
        setResult({ message: `Run ${erased.run_id} was erased.` });
        setTarget('');
      } else if (subject.success) {
        const { erased, held, live, more } = await eraseSubject(client, subject.data);
        setResult({
          message: `Erased: ${String(erased)}. Held: ${String(held)}. Live: ${String(live)}.`,
          batch: { held, live, more },
        });
        if (!more && held === 0 && live === 0) setTarget('');
      }
      // Subject batches return counts only. Drop cached lists and details that may contain erased data.
      for (const queryKey of [queryKeys.runs(), queryKeys.approvals()]) {
        cache.removeQueries({ queryKey, type: 'inactive' });
        // The operator may have navigated to one of these queries while erasure was pending.
        void cache.resetQueries({ queryKey, type: 'active' });
      }
      void Promise.all([
        cache.invalidateQueries({ queryKey: queryKeys.allWorkflowStats() }),
        cache.invalidateQueries({ queryKey: queryKeys.audit() }),
      ]);
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        void submit(event);
      }}
      className={SETTINGS_CARD}
      aria-labelledby={titleId}
    >
      <h2 id={titleId} className="m-0 text-base">
        {run ? 'Erase by run ID' : 'Erase by subject'}
      </h2>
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
  );
}

export function DataRetentionPage({
  verifyWriteAccess,
}: {
  verifyWriteAccess: WriteAccess;
}): JSX.Element {
  const { client } = useApi();
  const retention = useQuery({
    queryKey: queryKeys.retention(),
    queryFn: ({ signal }) => getRetention(client, signal),
  });

  return (
    <>
      <section className={SETTINGS_CARD} aria-labelledby="retention-title">
        <h2 id="retention-title" className="m-0 text-base">
          Run retention
        </h2>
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
      </section>
      <ErasureForm kind="run" verifyWriteAccess={verifyWriteAccess} />
      <ErasureForm kind="subject" verifyWriteAccess={verifyWriteAccess} />
    </>
  );
}
