import type { AccountExport } from '@relay/contract';
import { useId, useState, type JSX } from 'react';
import { buttonClass, Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Panel, PANEL_LIST, PANEL_PAD, PANEL_ROW } from '../components/panel.js';
import { Time } from '../components/time.js';
import {
  accountExportHref,
  useAccountExports,
  useCreateAccountExport,
} from '../hooks/use-account.js';

// The api's ACCOUNT_EXPORT_TTL_DAYS and ACCOUNT_EXPORT_EVERY_SECONDS (D-2407), for the copy only;
// the console bundles no contract values outside its browser entries.
const KEPT_DAYS = 7;

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} bytes`;
  if (bytes < 1024 * 1024) return `${String(Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ExportRow(props: { file: AccountExport; asked: boolean }): JSX.Element {
  const { file } = props;
  return (
    <li className={`${PANEL_ROW} flex flex-wrap items-center justify-between gap-3`}>
      <span className="grid min-w-0">
        <span>
          Made <Time value={file.created_at} />, {fileSize(file.bytes)}
          {props.asked && <span className="font-medium"> (from your email)</span>}
        </span>
        <span className="text-sm text-fg-muted">
          Download until <Time value={file.expires_at} />
        </span>
      </span>
      <a
        className={buttonClass(props.asked ? 'primary' : 'secondary')}
        href={accountExportHref(file.id)}
        download
        // The email's link opens this page; its file is the one to reach first.
        ref={props.asked ? focusOnMount : undefined}
      >
        Download
        <span className="sr-only">
          {' '}
          the export made <Time value={file.created_at} />
        </span>
      </a>
    </li>
  );
}

function focusOnMount(node: HTMLAnchorElement | null): void {
  node?.focus();
}

/**
 * Export my data (REQ-726 part three): one JSON file of what Relay holds about the person, built
 * while the request waits. The email for it links back here with `?export=`, which the list
 * picks out; the link carries no token, so the file still needs this session.
 */
export function ExportCard(props: { asked: string | null }): JSX.Element {
  const id = useId();
  const exports = useAccountExports(true);
  const create = useCreateAccountExport();
  const [made, setMade] = useState<{ emailed: boolean } | null>(null);
  const list = exports.data?.exports ?? [];
  const askedGone =
    props.asked !== null && exports.isSuccess && !list.some((f) => f.id === props.asked);

  // Shown once the list answers: an api without exports (null) gets no card at all.
  if (exports.isPending || exports.data === null) return <></>;
  return (
    <Panel titleId={`${id}-h`} title="Your data" flush>
      <div className={`${PANEL_PAD} grid gap-3`}>
        <p className="m-0">
          Export my data makes one JSON file with what Relay keeps about your account. Each file can
          be downloaded for {KEPT_DAYS} days, and a new one can be made once an hour.
        </p>
        {askedGone && (
          <p className="m-0" role="alert">
            The export from that email has expired or belongs to another account. Make a new one.
          </p>
        )}
        {exports.isError ? (
          // Without the list a new file couldn't be seen or downloaded here, so read it first.
          <ErrorBanner error={exports.error} onRetry={() => void exports.refetch()} />
        ) : (
          <div>
            <Button
              variant="secondary"
              disabled={create.isPending}
              onClick={() => {
                setMade(null);
                create.mutate(undefined, {
                  onSuccess: (file) => {
                    setMade({ emailed: file.emailed });
                  },
                });
              }}
            >
              {create.isPending ? 'Preparing your export...' : 'Export my data'}
            </Button>
          </div>
        )}
        <p className="m-0" role="status">
          {create.isPending
            ? 'Gathering your data. This can take a minute; keep this page open.'
            : made === null
              ? ''
              : made.emailed
                ? 'Your export is ready below. A link to it is on its way to your email too.'
                : 'Your export is ready below.'}
        </p>
        {create.error !== null && <ErrorBanner error={create.error} />}
      </div>
      {list.length > 0 && (
        <ul className={`${PANEL_LIST} border-t border-border`} aria-label="Your exports">
          {list.map((file) => (
            <ExportRow key={file.id} file={file} asked={file.id === props.asked} />
          ))}
        </ul>
      )}
    </Panel>
  );
}
