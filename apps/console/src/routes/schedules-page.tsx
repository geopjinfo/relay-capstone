import { Link } from '@tanstack/react-router';
import { useRef, useState, type JSX } from 'react';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { ErrorBanner } from '../components/error-banner.js';
import { UndoRefused, useUndoToast } from '../components/undo-toast.js';
import { VERBS } from '../copy/copy.js';
import { Time } from '../components/time.js';
import { usePublishedTriggers } from '../hooks/use-published-triggers.js';
import { useSchedule, type ScheduleAction } from '../hooks/use-schedules.js';
import { Panel } from '../components/panel.js';
import { SETTINGS_LABEL, SettingsReadState } from './settings-controls.js';

export function SchedulesPage({
  writable,
  verifyWriteAccess,
}: {
  writable: boolean;
  verifyWriteAccess: () => Promise<boolean>;
}): JSX.Element {
  const workflows = usePublishedTriggers();
  const [selected, setSelected] = useState('');
  if (workflows.data === undefined)
    return (
      <SettingsReadState
        query={workflows}
        unavailable="Schedules are unavailable in this environment."
      />
    );
  const scheduled = workflows.data.filter(({ trigger }) => trigger.type === 'schedule');
  const workflow = scheduled.find(({ id }) => selected === id) ?? scheduled[0];
  return (
    <>
      <p className="m-0 text-sm text-fg-muted">
        Published schedules are configured in the workflow definition.
      </p>
      {workflows.isError && <SettingsReadState query={workflows} />}
      {workflow === undefined ? (
        <p>No published schedules yet.</p>
      ) : (
        <>
          <label className={SETTINGS_LABEL}>
            Scheduled workflow
            <select
              className="min-w-0 rounded-control border border-border-strong bg-surface px-2 py-1 font-sans text-sm tracking-normal text-fg normal-case"
              value={workflow.id}
              onChange={(event) => {
                setSelected(event.currentTarget.value);
              }}
            >
              {scheduled.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <ScheduleDetails
            key={workflow.id}
            id={workflow.id}
            name={workflow.name}
            writable={writable}
            verifyWriteAccess={verifyWriteAccess}
          />
        </>
      )}
    </>
  );
}

function ScheduleDetails({
  id,
  name,
  writable,
  verifyWriteAccess,
}: {
  id: string;
  name: string;
  writable: boolean;
  verifyWriteAccess: () => Promise<boolean>;
}): JSX.Element {
  const { schedule, change, undo: undoChange, refresh } = useSchedule(id, verifyWriteAccess);
  const [confirm, setConfirm] = useState(false);
  const actionButton = useRef<HTMLButtonElement>(null);
  const undo = useUndoToast(`schedule:${id}`);
  // Pause and resume each offer Undo (REQ-362), which runs without the pause confirm.
  const act = (next: ScheduleAction): void => {
    undo.withdraw();
    change.mutate(next, {
      onSuccess: (changed) => {
        if (!changed) return;
        const back = next === 'pause' ? 'resume' : 'pause';
        undo.offer({
          title: next === 'pause' ? `Paused ${name}` : `Resumed ${name}`,
          description:
            next === 'pause'
              ? 'No scheduled runs start until it resumes.'
              : 'Scheduled runs start again from the next fire time.',
          label: VERBS.undo,
          undo: async () => {
            // The same check the page's own buttons make; the api checks the role either way.
            if (!(await verifyWriteAccess()))
              throw new UndoRefused('Your role no longer allows changing schedules.');
            await undoChange(back);
          },
          done: back === 'pause' ? `Paused ${name} again.` : `Resumed ${name} again.`,
          refresh,
        });
      },
    });
  };

  const current = schedule.data;
  if (current === undefined)
    return (
      <SettingsReadState
        query={schedule}
        unavailable="This schedule is unavailable. Check that schedules are enabled and the workflow still has a published schedule trigger."
      />
    );
  return (
    <Panel
      titleId="schedule-workflow"
      title={
        <Link to="/workflows/$workflowId" params={{ workflowId: id }}>
          {name}
        </Link>
      }
      actions={
        <p
          className="m-0 inline-flex items-center gap-1.5 rounded-control border border-border bg-subtle px-1.5 text-xs"
          role="status"
        >
          <span
            aria-hidden="true"
            className={`size-1.5 rounded-control ${current.paused ? 'bg-fg-subtle' : 'bg-success-solid'}`}
          />
          {current.paused ? 'Paused' : 'Active'}
        </p>
      }
    >
      <dl className="m-0 grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_minmax(0,1fr)] [&_dt]:label-caps [&_dt]:text-fg-subtle [&>div]:contents">
        <div>
          <dt>Cron</dt>
          <dd>
            <code>{current.cron}</code>
          </dd>
        </div>
        <div>
          <dt>Time zone</dt>
          <dd>{current.timezone}</dd>
        </div>
        <div>
          <dt>Overlap</dt>
          <dd>
            {current.overlap === 'skip'
              ? 'Skip while a previous run is live'
              : 'Allow overlapping runs'}
          </dd>
        </div>
        <div>
          <dt>Catch up after downtime</dt>
          <dd>{current.catch_up === 'once' ? 'Run once' : 'Skip missed runs'}</dd>
        </div>
        <div>
          <dt>Next fire (local time)</dt>
          <dd>
            {current.paused ? (
              'Paused until resumed'
            ) : (
              <Time value={current.next_fire_at} empty="No upcoming occurrence" />
            )}
          </dd>
        </div>
        <div>
          <dt>Last fire (local time)</dt>
          <dd>
            <Time value={current.last_fired_at} empty="Never" />
          </dd>
        </div>
      </dl>
      {schedule.isError && <SettingsReadState query={schedule} />}
      {writable && (
        <>
          {change.isError && <ErrorBanner error={change.error} />}
          <Button
            ref={actionButton}
            variant="secondary"
            className="justify-self-start"
            aria-disabled={change.isPending}
            onClick={() => {
              if (change.isPending) return;
              if (current.paused) act('resume');
              else setConfirm(true);
            }}
          >
            {current.paused ? 'Resume schedule' : 'Pause schedule'}
          </Button>
          <ConfirmDialog
            copy={
              confirm
                ? {
                    title: 'Pause schedule?',
                    description: (
                      <span className="wrap-anywhere">
                        {name} will stop starting scheduled runs. Occurrences missed while paused
                        are skipped when you resume.
                      </span>
                    ),
                    confirm: 'Pause',
                    destructive: true,
                  }
                : null
            }
            onCancel={() => {
              setConfirm(false);
              actionButton.current?.focus();
            }}
            onConfirm={() => {
              setConfirm(false);
              act('pause');
            }}
          />
        </>
      )}
    </Panel>
  );
}
