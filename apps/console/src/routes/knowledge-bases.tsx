import { useState, type JSX, type SubmitEvent } from 'react';
import { hrefFor } from '../app/router.js';
import { Button } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Panel, PANEL_LIST, PANEL_PAD, PANEL_ROW } from '../components/panel.js';
import { RelativeTime } from '../components/relative-time.js';
import { useCreateKnowledgeBase, useKnowledgeBases } from '../hooks/use-knowledge-bases.js';
import { refusal, SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';

const EDITORS = new Set(['editor', 'admin', 'owner']);

/** Editors, admins and owners hold workflows:write, which every knowledge base write needs. */
export function canEditKnowledge(role: string | null): boolean {
  return role !== null && EDITORS.has(role);
}

/** The api's name rule (contract KnowledgeBaseName), as an HTML pattern. */
export const KB_NAME_PATTERN = '[a-z0-9][a-z0-9_.\\-]{0,63}';

export function isKnowledgeBaseName(name: string): boolean {
  return /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(name);
}

/**
 * The workspace's knowledge bases for the retrieve step (REQ-475), shown on Integrations where the
 * flag is on. Editors make new ones here; each links to its own page for documents.
 */
export function KnowledgeBases(props: { canEdit: boolean }): JSX.Element {
  const list = useKnowledgeBases();
  return (
    <Panel titleId="knowledge-bases-title" title="Knowledge bases" flush>
      <div className={`grid gap-3 border-b border-border ${PANEL_PAD}`}>
        <p className="m-0 text-sm">
          Text a retrieve step searches by meaning. A step names its base by the name shown here.
        </p>
        {props.canEdit ? <NewKnowledgeBase /> : null}
      </div>
      {list.isPending ? (
        <div className={PANEL_PAD}>
          <Loading />
        </div>
      ) : list.isError ? (
        <div className={PANEL_PAD}>
          <ErrorBanner error={list.error} onRetry={() => void list.refetch()} />
        </div>
      ) : list.data.knowledge_bases.length === 0 ? (
        <EmptyState compact title="No knowledge base yet." />
      ) : (
        <ul className={PANEL_LIST} role="list">
          {list.data.knowledge_bases.map((base) => (
            <li
              key={base.name}
              className={`flex flex-wrap items-baseline justify-between gap-2 ${PANEL_ROW}`}
            >
              <div className="grid gap-1">
                <span className="font-mono wrap-anywhere">{base.name}</span>
                <span className="text-sm text-fg-muted wrap-anywhere">
                  Embedded with {base.embedding_model}, made{' '}
                  <RelativeTime value={base.created_at} now={list.dataUpdatedAt} />
                </span>
              </div>
              <a href={hrefFor({ name: 'knowledge_base', base: base.name })}>
                Documents <span className="visually-hidden">in {base.name}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function NewKnowledgeBase(): JSX.Element {
  const create = useCreateKnowledgeBase();
  const [notice, setNotice] = useState('');

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (create.isPending) return;
    const form = event.currentTarget;
    const name = new FormData(form).get('name');
    if (typeof name !== 'string') return;
    setNotice('');
    create.mutate(name, {
      onSuccess: (base) => {
        form.reset();
        setNotice(`Knowledge base ${base.name} made.`);
      },
      onError: (error) => {
        setNotice(refusal(error, 'Could not make the knowledge base. Try again.'));
      },
    });
  }

  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={submit}>
      <label className={SETTINGS_LABEL}>
        New knowledge base
        <input
          className={SETTINGS_INPUT}
          name="name"
          required
          maxLength={64}
          pattern={KB_NAME_PATTERN}
          autoComplete="off"
          spellCheck={false}
          aria-describedby="kb-name-help"
        />
      </label>
      <Button type="submit" variant="secondary" disabled={create.isPending}>
        Make it
      </Button>
      <p id="kb-name-help" className="m-0 basis-full text-sm text-fg-muted">
        Lowercase letters, digits, _, . and -, starting with a letter or digit.
      </p>
      <p role="status" className="m-0 basis-full empty:hidden">
        {notice}
      </p>
    </form>
  );
}
