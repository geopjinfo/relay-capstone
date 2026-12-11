import { lazy, Suspense, useRef, useState, type JSX } from 'react';
import type { AiCapture } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import type { ConfirmCopy } from '../components/confirm-dialog.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Panel } from '../components/panel.js';
import { useSetAiCapture, type ContentState } from '../hooks/use-ai-requests.js';

const ConfirmDialog = lazy(async () => {
  const m = await import('../components/confirm-dialog.js');
  return { default: m.ConfirmDialog };
});

/** The retention an admin can pick (D-2472); the api takes 1 to 30 days (D-2470). */
export const RETENTION_CHOICES = [7, 14, 30] as const;

const days = (n: number): string => `${String(n)} ${n === 1 ? 'day' : 'days'}`;

const turnOnCopy = (retention: number): ConfirmCopy => ({
  title: 'Turn on prompt capture?',
  description: (
    <>
      The AI gateway will keep the prompt and answer text of each call for {days(retention)}.
      Emails, phone numbers and card numbers are masked before anything is stored, but other
      customer data in a prompt is kept as it was sent. Owners and admins can read the text from
      this log, and each read is recorded in the audit log.
    </>
  ),
  confirm: 'Turn on capture',
});

const isStatus = (error: unknown, status: number): boolean =>
  error instanceof ApiError && error.status === status;

/**
 * Prompt capture for owners and admins (REQ-424 part four): off by default, a confirm before it
 * turns on, and a short retention. Text already stored expires on its own when capture goes off.
 */
export function CapturePanel(props: {
  capture: { data: AiCapture | undefined; error: unknown; isPending: boolean };
}): JSX.Element | null {
  const { data, error, isPending } = props.capture;
  const set = useSetAiCapture();
  const [asking, setAsking] = useState(false);
  const [retention, setRetention] = useState<number | null>(null);
  const turnOnRef = useRef<HTMLButtonElement>(null);

  // A role the api refuses (403), or an older api outside the default workspace (404), has
  // nothing to show here.
  if (isStatus(error, 404) || isStatus(error, 403)) return null;
  if (isPending) return <Loading />;
  if (data === undefined) return <ErrorBanner error={error} />;

  const allowed = RETENTION_CHOICES.some((c) => c === data.retention_days);
  // While on, a setting above the choices (made before the 30-day cap) still shows as itself.
  // While off, it is never offered: turning on sends the retention, and the api takes 30 at most.
  const stored = allowed || data.enabled ? data.retention_days : RETENTION_CHOICES[0];
  const chosen = retention ?? stored;
  const choices = allowed || !data.enabled ? RETENTION_CHOICES : [...RETENTION_CHOICES, stored];
  // Once a change settles the select follows the gateway again, so a refused choice goes back.
  const forget = {
    onSettled: () => {
      setRetention(null);
    },
  };

  return (
    <div className="mb-4">
      <Panel titleId="ai-capture-title" title="Prompt capture">
        <p className="m-0 max-w-prose text-sm" role="status">
          {data.enabled
            ? `On. Prompt and answer text is kept for ${days(data.retention_days)}, with emails, phone numbers and card numbers masked. Each read is recorded in the audit log.`
            : 'Off. The log keeps call details only. Text stored while capture was on expires on its own.'}
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1 label-caps text-fg-muted">
            Keep text for
            <select
              className="font-sans text-sm normal-case tracking-normal text-fg"
              value={chosen}
              disabled={set.isPending}
              onChange={(e) => {
                const next = Number(e.currentTarget.value);
                setRetention(next);
                // While off, the choice is sent with the turn-on, so nothing changes until then.
                if (data.enabled) set.mutate({ retention_days: next }, forget);
              }}
            >
              {choices.map((c) => (
                <option key={c} value={c}>
                  {days(c)}
                </option>
              ))}
            </select>
          </label>
          {!data.enabled && (
            <p className="m-0 self-center text-sm text-fg-muted">Applies when capture turns on.</p>
          )}
          {data.enabled ? (
            <Button
              variant="secondary"
              disabled={set.isPending}
              onClick={() => {
                set.mutate({ enabled: false }, forget);
              }}
            >
              Turn off capture
            </Button>
          ) : (
            <Button
              ref={turnOnRef}
              variant="secondary"
              disabled={set.isPending}
              onClick={() => {
                setAsking(true);
              }}
            >
              Turn on capture...
            </Button>
          )}
        </div>
        {set.error !== null && <ErrorBanner error={set.error} />}
        {asking && (
          <Suspense fallback={null}>
            <ConfirmDialog
              copy={turnOnCopy(chosen)}
              onCancel={() => {
                setAsking(false);
                setRetention(null);
                turnOnRef.current?.focus();
              }}
              onConfirm={() => {
                setAsking(false);
                set.mutate({ enabled: true, retention_days: chosen }, forget);
              }}
            />
          </Suspense>
        )}
      </Panel>
    </div>
  );
}

/** One call's stored messages and answer, or why there are none. */
export function CallContent(props: { state: ContentState; id: string }): JSX.Element {
  const { state } = props;
  return (
    <div id={props.id} className="grid gap-2 py-2">
      {state.kind === 'loading' && <Loading />}
      {state.kind === 'missing' && (
        <p className="m-0 text-sm text-fg-muted">
          No prompt was stored for this call. Capture was off when it ran, or its text has expired.
        </p>
      )}
      {state.kind === 'failed' && <ErrorBanner error={state.error} />}
      {state.kind === 'shown' && (
        <>
          <ol className="m-0 grid list-none gap-2 p-0" aria-label="Messages sent">
            {state.content.messages.map((m, i) => (
              <li key={i} className="grid gap-1">
                <span className="label-caps text-fg-muted">{m.role}</span>
                <pre className="m-0 whitespace-pre-wrap break-words font-mono text-xs">
                  {m.content}
                </pre>
              </li>
            ))}
          </ol>
          <div className="grid gap-1">
            <span className="label-caps text-fg-muted">Answer</span>
            {state.content.answer === null ? (
              <p className="m-0 text-sm text-fg-muted">
                No answer: no provider answered this call.
              </p>
            ) : (
              <pre className="m-0 whitespace-pre-wrap break-words font-mono text-xs">
                {state.content.answer}
              </pre>
            )}
          </div>
        </>
      )}
    </div>
  );
}
