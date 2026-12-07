import { useId, type JSX } from 'react';

import type { WorkspaceSetting } from '@relay/contract/settings';

import type { SettingHistoryEntry } from '@relay/contract/settings-history';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { useSettingHistory } from '../hooks/use-runtime-settings.js';

const shown = (value: number | null) => (value === null ? 'Not set' : value.toLocaleString());

function describe(entry: SettingHistoryEntry): string {
  if (entry.rollback_to !== null) return `Rolled back to version ${String(entry.rollback_to)}`;
  if (entry.rollback_before !== null) return 'Restored with its section';
  return 'Changed';
}

/**
 * A runtime setting's workspace versions, with a rollback for each earlier one (REQ-444). It sits in
 * the lazy Admin chunk, and fetches only when opened.
 */
export function SettingHistoryPanel({
  setting,
  all,
  section,
  busy,
}: {
  setting: WorkspaceSetting;
  /** The settings in this one's section, whose versions a restore sends. */
  all: readonly WorkspaceSetting[];
  section: 'limits' | 'security';
  /** The page is saving or reloading, so `setting.version` may be about to change. */
  busy: boolean;
}): JSX.Element {
  const id = useId();
  const { history, rollback } = useSettingHistory(setting, all, section);

  if (history.isError) {
    return <ErrorBanner error={history.error} onRetry={() => void history.refetch()} />;
  }
  if (history.data === undefined) return <Loading />;

  const outcome = rollback.data;
  const canRestore = !busy && !rollback.isPending;
  const canRollBack = !setting.readonly && canRestore;
  const entries = history.data.entries;

  return (
    <section aria-labelledby={`${id}-title`} className="mt-3 grid gap-2">
      <h3 id={`${id}-title`} className="m-0">
        History
      </h3>
      {rollback.isError && <ErrorBanner error={rollback.error} />}
      {/* Stays mounted so screen readers announce each new outcome. */}
      <p role="status" className="m-0 empty:hidden">
        {outcome === undefined
          ? ''
          : outcome.kind === 'conflict'
            ? 'This setting changed before the rollback landed. The latest values were loaded; review them and try again.'
            : outcome.message}
      </p>
      {entries.length === 0 ? (
        <p className="m-0">This workspace has not changed this setting.</p>
      ) : (
        <ol className="m-0 grid list-none gap-2 p-0">
          {entries.map((entry, index) => (
            <li key={entry.version} className="rounded-control border border-border p-2">
              <p className="m-0">
                <strong>Version {entry.version}</strong>: {shown(entry.before)} to{' '}
                {shown(entry.after)}. {describe(entry)} by{' '}
                <span className="wrap-anywhere">{entry.actor_id ?? entry.actor_type}</span> at{' '}
                <time dateTime={entry.at}>{entry.at}</time>
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {/* The newest version is the one in place, so there is nothing to roll back to. */}
                {index > 0 && (
                  <Button
                    variant="secondary"
                    disabled={!canRollBack}
                    onClick={() => {
                      rollback.mutate({ kind: 'one', entry });
                    }}
                  >
                    Roll back to version {entry.version}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  disabled={!canRestore}
                  onClick={() => {
                    rollback.mutate({ kind: 'all', entry });
                  }}
                >
                  Restore this section to before version {entry.version}
                </Button>
              </div>
            </li>
          ))}
        </ol>
      )}
      {history.data.truncated && (
        <p className="m-0 text-fg-muted">Showing the latest 100 versions.</p>
      )}
    </section>
  );
}
