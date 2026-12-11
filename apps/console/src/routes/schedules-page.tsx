import { Fragment, useRef, useState, type JSX } from 'react';
import { Link } from '@tanstack/react-router';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Panel, PANEL_PAD } from '../components/panel.js';
import { Time } from '../components/time.js';
import { UndoRefused, useUndoToast } from '../components/undo-toast.js';
import { VERBS } from '../copy/copy.js';
import { usePublishedTriggers } from '../hooks/use-published-triggers.js';
import { useSchedule, type ScheduleAction } from '../hooks/use-schedules.js';
import { SettingsReadState } from './settings-controls.js';

export function SchedulesPage({
  writable,
  verifyWriteAccess,
}: {
  writable: boolean;
  verifyWriteAccess: () => Promise<boolean>;
}): JSX.Element {
  const workflows = usePublishedTriggers();
  if (workflows.data === undefined)
    return (
      <SettingsReadState
        query={workflows}
        unavailable="Schedules are unavailable in this environment."
      />
    );
  const scheduled = workflows.data.filter(({ trigger }) => trigger.type === 'schedule');
  return (
    <>
      <p className="m-0 flex items-start gap-2 rounded-control border border-border bg-subtle p-3 text-sm text-fg-muted">
        <span aria-hidden="true">⏱</span>
        <span>Published schedules are configured in the workflow definition.</span>
      </p>
      {workflows.isError && <SettingsReadState query={workflows} />}
      <Panel
        titleId="schedules-title"
        title={
          <>
            <span aria-hidden="true">Schedules</span>
            <span className="sr-only">Schedules list</span>
          </>
        }
        flush
      >
        {scheduled.length === 0 ? (
          <p className={PANEL_PAD}>No published schedules yet.</p>
        ) : (
          <div className="table-scroll" role="region" aria-label="Schedules table" tabIndex={0}>
            <table className="w-full border-collapse text-left">
              <thead>
                <tr>
                  <th scope="col">Workflow</th>
                  <th scope="col">When</th>
                  <th scope="col">Next run</th>
                  <th scope="col">State</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {scheduled.map(({ id, name }) => (
                  <ScheduleRow
                    key={id}
                    id={id}
                    name={name}
                    writable={writable}
                    verifyWriteAccess={verifyWriteAccess}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}

function ScheduleStateChip({ paused }: { paused: boolean }): JSX.Element {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-control border border-border bg-subtle px-1.5 text-xs">
      <span
        className={`size-1.5 rounded-full ${paused ? 'bg-warning-solid' : 'bg-success-solid'}`}
        aria-hidden="true"
      />
      {paused ? 'Paused' : 'Active'}
    </span>
  );
}

function ScheduleRow({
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
      <tr className="border-t border-border">
        <th scope="row" className="py-2.5 pr-3 font-normal">
          <Link to="/workflows/$workflowId" params={{ workflowId: id }}>
            {name}
          </Link>
        </th>
        <td colSpan={4} className="py-2.5 pr-3">
          <SettingsReadState
            query={schedule}
            unavailable="This schedule is unavailable. Check that schedules are enabled and the workflow still has a published schedule trigger."
          />
        </td>
      </tr>
    );
  return (
    <Fragment>
      <tr className="border-t border-border">
        <th scope="row" className="py-2.5 pr-3 font-normal">
          <Link to="/workflows/$workflowId" params={{ workflowId: id }}>
            {name}
          </Link>
          <span className="block text-sm text-fg-muted">{current.timezone}</span>
        </th>
        <td className="py-2.5 pr-3">
          <code className="font-mono">{current.cron}</code>
          <span className="block text-sm text-fg-muted">
            {current.overlap === 'skip'
              ? 'Skip while a previous run is live'
              : 'Allow overlapping runs'}
          </span>
          <span className="block text-sm text-fg-muted">
            <span>{current.catch_up === 'once' ? 'Run once' : 'Skip missed runs'}</span> after
            downtime
          </span>
        </td>
        <td className="py-2.5 pr-3">
          {current.paused ? (
            'Paused until resumed'
          ) : (
            <Time value={current.next_fire_at} empty="No upcoming occurrence" />
          )}
          <span className="block text-sm text-fg-muted">
            Last fire{' '}
            <span>
              <Time value={current.last_fired_at} empty="Never" />
            </span>
          </span>
        </td>
        <td className="py-2.5 pr-3" role="status">
          <ScheduleStateChip paused={current.paused} />
        </td>
        <td className="py-2.5 pr-3">
          {writable && (
            <Button
              ref={actionButton}
              variant="ghost"
              aria-disabled={change.isPending}
              onClick={() => {
                if (change.isPending) return;
                if (current.paused) act('resume');
                else setConfirm(true);
              }}
            >
              {current.paused ? 'Resume schedule' : 'Pause schedule'}
            </Button>
          )}
        </td>
      </tr>
      {schedule.isError && (
        <tr className="border-t border-border">
          <td colSpan={5} className="py-2.5 pr-3">
            <SettingsReadState query={schedule} />
          </td>
        </tr>
      )}
      {writable && change.isError && (
        <tr className="border-t border-border">
          <td colSpan={5} className="py-2.5 pr-3">
            <ErrorBanner error={change.error} />
          </td>
        </tr>
      )}
      <ConfirmDialog
        copy={
          confirm
            ? {
                title: 'Pause schedule?',
                description: (
                  <span className="wrap-anywhere">
                    {name} will stop starting scheduled runs. Occurrences missed while paused are
                    skipped when you resume.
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
    </Fragment>
  );
}
