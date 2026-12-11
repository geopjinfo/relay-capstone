import type { KbDocument } from '@relay/contract';
import { useRef, useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { hrefFor } from '../app/router.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { Button } from '../components/button.js';
import { ConfirmDialog, type ConfirmCopy } from '../components/confirm-dialog.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import {
  useKbDocuments,
  useKnowledgeBase,
  useKnowledgeBaseWrites,
} from '../hooks/use-knowledge-bases.js';
import { canEditKnowledge, isKnowledgeBaseName } from './knowledge-bases.js';
import { refusal, SETTINGS_CARD, SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';

/** The contract's upload limits (KNOWLEDGE_BASE_LIMITS); the console imports contract types only. */
export const KB_UPLOAD_LIMITS = Object.freeze({
  documentBytes: 1024 * 1024,
  titleChars: 300,
  sourceChars: 2000,
});

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;
// Postgres refuses NUL. A lone surrogate can't get this far: FormData and the UTF-8 decoder both
// turn one into U+FFFD.
const storable = (text: string): boolean => !text.includes('\u0000');

async function readTextFile(file: File): Promise<string> {
  const bytes = await file.arrayBuffer();
  // fatal: a binary or mis-encoded file is refused rather than stored as replacement characters.
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

const SIZE = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} bytes`;
  if (bytes < 1024 * 1024) return `${SIZE.format(bytes / 1024)} KB`;
  return `${SIZE.format(bytes / (1024 * 1024))} MB`;
}

/**
 * One knowledge base (REQ-475): its documents, an upload form and removal for editors. An upload
 * is chunked and embedded on the api before anything is stored, so it can take a while.
 */
export function KnowledgeBasePage(props: { base: string; onRemoved: () => void }): JSX.Element {
  const { base: name } = props;
  const role = useWorkspaceRole();
  const canEdit = canEditKnowledge(role);
  // A name the api's rule refuses can't be a base, so it isn't asked for (the api would 400).
  const valid = isKnowledgeBaseName(name);
  const base = useKnowledgeBase(name, valid);
  const documents = useKbDocuments(name, base.isSuccess);
  const writes = useKnowledgeBaseWrites(name);
  const [confirm, setConfirm] = useState<
    { kind: 'base' } | { kind: 'document'; document: KbDocument } | null
  >(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [removed, setRemoved] = useState('');
  const missing = !valid || (base.error instanceof ApiError && base.error.status === 404);

  const copy: ConfirmCopy | null =
    confirm === null
      ? null
      : confirm.kind === 'base'
        ? {
            title: 'Remove this knowledge base?',
            description: (
              <span className="wrap-anywhere">
                Every document in {name} goes with it. A published retrieve step that searches{' '}
                {name} fails until a base with that name is filled again.
              </span>
            ),
            confirm: 'Remove',
            destructive: true,
            typeToConfirm: name,
          }
        : {
            title: 'Remove this document?',
            description: (
              <span className="wrap-anywhere">
                {confirm.document.title} and its {confirm.document.chunk_count} chunks leave {name}.
                A retrieve step stops finding them at once.
              </span>
            ),
            confirm: 'Remove',
            destructive: true,
          };

  return (
    <section aria-labelledby="kb-title" className="grid gap-4">
      <p className="m-0">
        <a href={hrefFor({ name: 'integrations' })}>Back to Integrations</a>
      </p>
      <h1 id="kb-title" ref={heading} tabIndex={-1} className="m-0 wrap-anywhere">
        Knowledge base {name}
      </h1>
      {missing ? (
        <p className="m-0">There is no knowledge base named {name} in this workspace.</p>
      ) : base.isPending ? (
        <Loading />
      ) : base.isError ? (
        <ErrorBanner error={base.error} onRetry={() => void base.refetch()} />
      ) : (
        <>
          <dl className="m-0 grid gap-1 text-sm">
            <div>
              <dt className="inline text-fg-muted">Embedding model: </dt>
              <dd className="inline m-0 font-mono wrap-anywhere">{base.data.embedding_model}</dd>
            </div>
            <div>
              <dt className="inline text-fg-muted">Made: </dt>
              <dd className="inline m-0">
                <Time value={base.data.created_at} />
                {base.data.created_by === null ? null : <> by {base.data.created_by}</>}
              </dd>
            </div>
          </dl>
          <p className="m-0">
            A retrieve step searches it with{' '}
            <code className="wrap-anywhere">knowledge_base: {name}</code>.
          </p>
          {canEdit ? <UploadForm name={name} upload={writes.upload} /> : null}
          <h2 className="m-0 text-lg">Documents</h2>
          <p role="status" className="m-0 empty:hidden">
            {removed}
          </p>
          {writes.removeDocument.isError ? (
            <ErrorBanner error={writes.removeDocument.error} />
          ) : null}
          {documents.isPending ? (
            <Loading />
          ) : documents.isError ? (
            <ErrorBanner error={documents.error} onRetry={() => void documents.refetch()} />
          ) : documents.data.documents.length === 0 ? (
            <EmptyState compact title="No documents yet." />
          ) : (
            <ul className="m-0 grid list-none gap-2 p-0" role="list">
              {documents.data.documents.map((doc) => (
                <li key={doc.id} className={SETTINGS_CARD}>
                  <h3 className="m-0 text-base">{doc.title}</h3>
                  {doc.source === null ? null : (
                    <p className="m-0 text-sm text-fg-muted">From {doc.source}</p>
                  )}
                  <p className="m-0 text-sm">
                    {sizeOf(doc.bytes)}, {doc.chunk_count}{' '}
                    {doc.chunk_count === 1 ? 'chunk' : 'chunks'}, added{' '}
                    <Time value={doc.created_at} />
                    {doc.created_by === null ? null : <> by {doc.created_by}</>}
                  </p>
                  {canEdit ? (
                    <Button
                      variant="secondary"
                      className="justify-self-start wrap-anywhere"
                      aria-disabled={writes.removeDocument.isPending}
                      onClick={(event) => {
                        if (writes.removeDocument.isPending) return;
                        trigger.current = event.currentTarget;
                        setConfirm({ kind: 'document', document: doc });
                      }}
                    >
                      Remove <span className="visually-hidden">{doc.title}</span>
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {canEdit ? (
            <div className="grid gap-2">
              <h2 className="m-0 text-lg">Remove the base</h2>
              {writes.remove.isError ? <ErrorBanner error={writes.remove.error} /> : null}
              <Button
                variant="destructive"
                className="justify-self-start"
                aria-disabled={writes.remove.isPending}
                onClick={(event) => {
                  if (writes.remove.isPending) return;
                  trigger.current = event.currentTarget;
                  setConfirm({ kind: 'base' });
                }}
              >
                Remove {name}
              </Button>
            </div>
          ) : null}
        </>
      )}
      <ConfirmDialog
        copy={copy}
        onCancel={() => {
          setConfirm(null);
          trigger.current?.focus();
        }}
        onConfirm={() => {
          if (confirm?.kind === 'base') {
            writes.remove.mutate(undefined, {
              onSuccess: () => {
                props.onRemoved();
                writes.forget();
              },
            });
          } else if (confirm?.kind === 'document') {
            writes.removeDocument.mutate(confirm.document.id, {
              onSuccess: () => {
                // The row and its button are gone; the heading is the nearest stable place,
                // unless the person has already moved on.
                if (
                  document.activeElement === trigger.current ||
                  document.activeElement === document.body ||
                  !document.body.contains(document.activeElement)
                )
                  heading.current?.focus();
                setRemoved(`${confirm.document.title} removed.`);
              },
            });
          }
          setConfirm(null);
        }}
      />
    </section>
  );
}

function uploadFailure(error: unknown): string {
  if (error instanceof ApiError && error.code === 'embedding_upstream_failed')
    return 'The embeddings service failed or took too long, so nothing was stored. Try again.';
  // No answer doesn't mean nothing was stored: the api may still commit after the console stops
  // waiting, and a second upload would store the text twice.
  if (error instanceof ApiError && (error.kind === 'timeout' || error.kind === 'network'))
    return 'No answer came back, so the document may still be added. Check the list below before adding it again.';
  return refusal(error, 'Could not add the document. Try again.');
}

type Upload = ReturnType<typeof useKnowledgeBaseWrites>['upload'];

function UploadForm(props: { name: string; upload: Upload }): JSX.Element {
  const { upload } = props;
  const [notice, setNotice] = useState('');
  const [reading, setReading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const busy = reading || upload.isPending;

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const title = fields.get('title');
    const source = fields.get('source');
    const typed = fields.get('text');
    if (typeof title !== 'string' || typeof source !== 'string' || typeof typed !== 'string')
      return;
    const file = fileInput.current?.files?.item(0) ?? null;
    setNotice('');
    let text = typed;
    if (file !== null) {
      // A UTF-8 character is at least one byte, so a bigger file can't fit; don't read it.
      if (file.size > KB_UPLOAD_LIMITS.documentBytes) {
        setNotice(`${file.name} is over 1 MiB. Split it into smaller documents.`);
        return;
      }
      setReading(true);
      try {
        text = await readTextFile(file);
      } catch {
        setNotice(`${file.name} isn't UTF-8 text. Save it as plain text and choose it again.`);
        return;
      } finally {
        setReading(false);
      }
    }
    if (text.trim() === '') {
      setNotice('Paste the text or choose a text file.');
      return;
    }
    if (utf8Bytes(text) > KB_UPLOAD_LIMITS.documentBytes) {
      setNotice('The text is over 1 MiB. Split it into smaller documents.');
      return;
    }
    if (title.trim() === '') {
      setNotice('Give the document a title.');
      return;
    }
    if (!storable(text)) {
      setNotice('The text holds a NUL character, which Relay can’t store. Remove it first.');
      return;
    }
    const from = source.trim() !== '' ? source.trim() : (file?.name ?? '');
    upload.mutate(
      {
        title: title.trim(),
        source: from === '' ? null : from.slice(0, KB_UPLOAD_LIMITS.sourceChars),
        text,
      },
      {
        onSuccess: (doc) => {
          form.reset();
          setNotice(
            `${doc.title} added in ${String(doc.chunk_count)} ${doc.chunk_count === 1 ? 'chunk' : 'chunks'}.`,
          );
        },
        onError: (error) => {
          setNotice(uploadFailure(error));
        },
      },
    );
  }

  return (
    <form
      className={SETTINGS_CARD}
      aria-labelledby="kb-upload-title"
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <h2 id="kb-upload-title" className="m-0 text-lg">
        Add a document
      </h2>
      <label className={SETTINGS_LABEL}>
        Title
        <input
          className={SETTINGS_INPUT}
          name="title"
          required
          maxLength={KB_UPLOAD_LIMITS.titleChars}
          autoComplete="off"
        />
      </label>
      <label className={SETTINGS_LABEL}>
        Source (optional)
        <input
          className={SETTINGS_INPUT}
          name="source"
          maxLength={KB_UPLOAD_LIMITS.sourceChars}
          autoComplete="off"
          aria-describedby="kb-source-help"
        />
      </label>
      <p id="kb-source-help" className="m-0 text-sm">
        A file name or URL, shown beside a passage the step finds. A chosen file’s name is used when
        this is empty.
      </p>
      <label className="grid min-w-0 gap-1 label-caps">
        Text
        <textarea className={`${SETTINGS_INPUT} min-h-32`} name="text" spellCheck={false} />
      </label>
      <label className={SETTINGS_LABEL}>
        Or a text file
        <input
          className={SETTINGS_INPUT}
          type="file"
          accept=".txt,.md,.markdown,.csv,.json,text/plain,text/markdown"
          ref={fileInput}
          aria-describedby="kb-file-help"
        />
      </label>
      <p id="kb-file-help" className="m-0 text-sm">
        Plain UTF-8 text, at most 1 MiB. A chosen file replaces the pasted text. It is split into
        chunks and embedded before it is stored, which can take up to two minutes.
      </p>
      <Button type="submit" className="justify-self-start" disabled={busy}>
        {upload.isPending ? 'Adding…' : 'Add document'}
      </Button>
      <p role="status" className="m-0 empty:hidden">
        {notice}
      </p>
    </form>
  );
}
