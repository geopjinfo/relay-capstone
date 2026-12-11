import { useId, useState, type JSX } from 'react';
import type { StepComment, StepThread } from '@relay/contract';
import { Badge } from '../components/badge.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { RelativeTime } from '../components/relative-time.js';
import { useStepComments } from './use-step-comments.js';
import { FIELD_TEXTAREA } from '../components/field.js';

const SMALL = 'justify-self-start px-2! py-0.5! text-xs';

function CommentBody(props: { comment: StepComment; now: number }): JSX.Element {
  const c = props.comment;
  return (
    <div className="grid gap-1">
      <p className="m-0 flex flex-wrap items-baseline gap-2 text-xs text-fg-muted">
        <span className="font-semibold text-fg">{c.yours ? `${c.author} (you)` : c.author}</span>
        <RelativeTime value={c.created_at} now={props.now} />
        {c.mentions_you && (
          <Badge tone="info" corner="own" size="none" className="rounded-full px-1.5">
            Mentions you
          </Badge>
        )}
      </p>
      <p className="m-0 text-sm whitespace-pre-wrap wrap-anywhere">{c.body}</p>
    </div>
  );
}

/** A textarea and its button, cleared once the comment lands. */
function Composer(props: {
  label: string;
  action: string;
  busy: boolean;
  onSend: (body: string) => Promise<unknown>;
  onCancel?: () => void;
}): JSX.Element {
  const id = useId();
  const hint = useId();
  const [text, setText] = useState('');
  const send = (): void => {
    if (text.trim() === '' || props.busy) return;
    props.onSend(text).then(
      () => {
        setText('');
      },
      () => {
        // The section's status says why; the text stays so nothing typed is lost.
      },
    );
  };
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="text-xs font-medium">
        {props.label}
      </label>
      <textarea
        id={id}
        rows={2}
        value={text}
        maxLength={4_000}
        aria-describedby={hint}
        className={FIELD_TEXTAREA}
        onChange={(e) => {
          setText(e.target.value);
        }}
        onKeyDown={(e) => {
          // Ctrl+Enter sends, as in most comment boxes; Enter alone is a new line.
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            send();
          }
        }}
      />
      <p id={hint} className="m-0 text-xs text-fg-muted">
        Type @ and a member’s email to mention them. Ctrl+Enter sends.
      </p>
      <div className="flex flex-wrap gap-1">
        <Button variant="secondary" className={SMALL} onClick={send} aria-disabled={props.busy}>
          {props.action}
        </Button>
        {props.onCancel !== undefined && (
          <Button variant="ghost" className={SMALL} onClick={props.onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

function Thread(props: {
  thread: StepThread;
  now: number;
  busy: boolean;
  onReply: (body: string) => Promise<unknown>;
  onResolve: (resolved: boolean) => void;
}): JSX.Element {
  const t = props.thread;
  const [replying, setReplying] = useState(false);
  const resolved = t.resolved_at !== null;
  return (
    <li className="grid gap-2 rounded-control border p-2">
      <CommentBody comment={t} now={props.now} />
      {t.replies.length > 0 && (
        <ol
          aria-label={`Replies to ${t.author}`}
          className="m-0 grid list-none gap-2 border-l-2 pl-3"
        >
          {t.replies.map((r) => (
            <li key={r.id}>
              <CommentBody comment={r} now={props.now} />
            </li>
          ))}
        </ol>
      )}
      {resolved && (
        <p className="m-0 text-xs text-fg-muted">
          Resolved by {t.resolved_by ?? 'someone'},{' '}
          <RelativeTime value={t.resolved_at} now={props.now} />
        </p>
      )}
      {replying ? (
        <Composer
          label={`Reply to ${t.author}`}
          action="Send reply"
          busy={props.busy}
          onSend={(body) =>
            props.onReply(body).then(() => {
              setReplying(false);
            })
          }
          onCancel={() => {
            setReplying(false);
          }}
        />
      ) : (
        <div className="flex flex-wrap gap-1">
          {!resolved && (
            <Button
              variant="secondary"
              className={SMALL}
              onClick={() => {
                setReplying(true);
              }}
            >
              Reply
            </Button>
          )}
          <Button
            variant="secondary"
            className={SMALL}
            aria-disabled={props.busy}
            onClick={() => {
              if (!props.busy) props.onResolve(!resolved);
            }}
          >
            {resolved ? 'Reopen thread' : 'Resolve thread'}
          </Button>
        </div>
      )}
    </li>
  );
}

/**
 * Review comments on the selected step (REQ-331). Threads are kept on the saved workflow, so a
 * step that is only in this tab's edits can't have any yet. Nothing here changes the definition.
 */
export function StepComments(props: { workflowId: string; nodeId: string }): JSX.Element | null {
  const { enabled, threads, add, resolve } = useStepComments(props.workflowId, props.nodeId);
  const heading = useId();
  const [said, setSaid] = useState('');
  if (!enabled) return null;
  const list = threads.data?.threads ?? [];
  const open = list.filter((t) => t.resolved_at === null);
  const done = list.filter((t) => t.resolved_at !== null);
  const now = threads.dataUpdatedAt;
  const busy = add.isPending || resolve.isPending;
  const failed = (error: unknown): void => {
    setSaid(error instanceof Error ? `Not saved: ${error.message}` : 'Not saved. Try again.');
  };
  const reply = (threadId: string) => (body: string) =>
    add.mutateAsync({ body, threadId }).then(
      () => {
        setSaid('Reply added.');
      },
      (error: unknown) => {
        failed(error);
        throw error;
      },
    );
  const setResolved = (threadId: string, resolved: boolean): void => {
    resolve.mutate(
      { threadId, resolved },
      {
        onSuccess: () => {
          setSaid(resolved ? 'Thread resolved.' : 'Thread reopened.');
        },
        onError: failed,
      },
    );
  };
  const items = (ts: readonly StepThread[]) =>
    ts.map((t) => (
      <Thread
        key={t.id}
        thread={t}
        now={now}
        busy={busy}
        onReply={reply(t.id)}
        onResolve={(r) => {
          setResolved(t.id, r);
        }}
      />
    ));
  return (
    <section aria-labelledby={heading} className="grid gap-2 border-t pt-2">
      <h3 id={heading} className="m-0 text-sm">
        Comments
      </h3>
      {threads.isPending && <p className="m-0 text-sm text-fg-muted">Loading comments…</p>}
      {threads.isError && (
        <ErrorBanner
          error={threads.error}
          onRetry={() => {
            void threads.refetch();
          }}
        />
      )}
      {threads.isSuccess && open.length === 0 && (
        <p className="m-0 text-sm text-fg-muted">No open comments on this step.</p>
      )}
      {open.length > 0 && (
        <ol aria-label="Open threads" className="m-0 grid list-none gap-2 p-0">
          {items(open)}
        </ol>
      )}
      {done.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm">{`Resolved threads (${String(done.length)})`}</summary>
          <ol aria-label="Resolved threads" className="m-0 mt-2 grid list-none gap-2 p-0">
            {items(done)}
          </ol>
        </details>
      )}
      {threads.isSuccess && (
        <Composer
          label={`New comment on ${props.nodeId}`}
          action="Comment"
          busy={busy}
          onSend={(body) =>
            add.mutateAsync({ body }).then(
              () => {
                setSaid('Comment added.');
              },
              (error: unknown) => {
                failed(error);
                throw error;
              },
            )
          }
        />
      )}
      {/* Displayed even when empty, so a message that arrives is announced. */}
      <p aria-live="polite" className="m-0 text-xs">
        {said}
      </p>
    </section>
  );
}
