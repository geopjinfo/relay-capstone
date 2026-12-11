import type { OrgWorkspace } from '@relay/contract';
import { useEffect, useRef, useState, type JSX } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ConfirmDialog, type ConfirmCopy } from '../../components/confirm-dialog.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Panel } from '../../components/panel.js';
import { Loading } from '../../components/loading.js';
import { CountUp } from '../../motion/count-up.js';
import {
  currentOrgSlug,
  useActiveWorkspace,
  useMyOrgs,
  useOrgWorkspaces,
  type WorkspaceChange,
} from '../../hooks/use-org-settings.js';
import { CreateSpaceDialog } from './create-space-dialog.js';

const CONTROL = 'min-h-8 rounded-control border border-border-strong bg-surface px-2';

const DONE: Record<WorkspaceChange['kind'], string> = {
  create: 'Workspace created.',
  rename: 'Workspace renamed.',
  archive: 'Workspace updated.',
};

const COUNT = new Intl.NumberFormat('en-US');

// CountUp counts only when a row first mounts; later reads replace the number.
function WorkspaceCount(props: { value: number }): JSX.Element {
  return <CountUp value={props.value} format={(v) => COUNT.format(v)} run />;
}

function RenameCell(props: {
  ws: OrgWorkspace;
  busy: boolean;
  onRename: (name: string) => void;
}): JSX.Element {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(props.ws.name);
  const renameButton = useRef<HTMLButtonElement>(null);
  // Set when the form closes, so focus lands back on Rename instead of the page body.
  const returnFocus = useRef(false);
  // Waits for the save to settle: a disabled button can't take focus.
  useEffect(() => {
    if (!editing && returnFocus.current && !props.busy) {
      renameButton.current?.focus();
      returnFocus.current = false;
    }
  }, [editing, props.busy]);
  if (!editing)
    return (
      <Button
        ref={renameButton}
        variant="ghost"
        disabled={props.busy}
        onClick={() => {
          setEditing(true);
        }}
      >
        Rename<span className="sr-only"> {props.ws.name}</span>
      </Button>
    );
  return (
    <form
      className="flex flex-wrap gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = name.trim();
        if (trimmed !== '' && trimmed !== props.ws.name) props.onRename(trimmed);
        returnFocus.current = true;
        setEditing(false);
      }}
    >
      <input
        aria-label={`New name for ${props.ws.name}`}
        className={CONTROL}
        maxLength={120}
        value={name}
        onChange={(event) => {
          setName(event.target.value);
        }}
      />
      <Button type="submit" variant="secondary">
        Save name
      </Button>
    </form>
  );
}

/** Admin > Workspace > Workspaces (REQ-730): the org's workspaces, create, rename, archive. */
export function WorkspacesPage(): JSX.Element {
  const orgs = useMyOrgs();
  const active = useActiveWorkspace();
  const slug = orgs.data ? currentOrgSlug(orgs.data, active) : null;
  const { workspaces, change } = useOrgWorkspaces(slug);
  const [creating, setCreating] = useState(false);
  // A fresh dialog per opening, so a reopened one starts empty.
  const [dialogKey, setDialogKey] = useState(0);
  const [lastKind, setLastKind] = useState<WorkspaceChange['kind'] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ copy: ConfirmCopy; change: WorkspaceChange } | null>(
    null,
  );

  const run = (c: WorkspaceChange, after?: () => void): void => {
    setNotice(null);
    setLastKind(c.kind);
    change.mutate(c, {
      onSuccess: () => {
        setNotice(DONE[c.kind]);
        after?.();
      },
    });
  };

  if (orgs.isPending || (slug !== null && workspaces.isPending)) return <Loading />;
  if (orgs.isError) return <ErrorBanner error={orgs.error} onRetry={() => void orgs.refetch()} />;
  if (workspaces.error instanceof ApiError && workspaces.error.status === 403)
    return <p>Only organization owners and admins can manage its workspaces.</p>;
  if (workspaces.isError)
    return <ErrorBanner error={workspaces.error} onRetry={() => void workspaces.refetch()} />;
  if (slug === null || !workspaces.data)
    return <p>More than one workspace needs a Relay version with organizations.</p>;

  return (
    <div className="grid gap-3">
      {/* Always mounted, so the text that arrives in it is announced. */}
      <p role="status" className="m-0 empty:hidden">
        {notice}
      </p>
      {/* A failed create shows in its dialog, which stays open over the page. */}
      {change.error !== null && lastKind !== 'create' && <ErrorBanner error={change.error} />}
      <Panel
        titleId="org-workspaces"
        title="All workspaces"
        flush
        actions={
          <>
            <span className="text-sm text-fg-subtle">
              {workspaces.data.workspaces.filter((w) => !w.archived).length} active
            </span>
            <Button
              variant="primary"
              disabled={change.isPending}
              onClick={() => {
                change.reset();
                setDialogKey((k) => k + 1);
                setCreating(true);
              }}
            >
              New workspace
            </Button>
          </>
        }
      >
        <div
          className="table-scroll"
          role="region"
          aria-label="Workspaces in this organization"
          tabIndex={0}
        >
          <table className="w-full border-collapse text-left">
            <thead>
              <tr>
                <th scope="col">Workspace</th>
                <th scope="col">Members</th>
                <th scope="col">Runs this period</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {workspaces.data.workspaces.map((ws) => (
                <tr key={ws.id} className="border-t border-border">
                  <th scope="row" className="py-2.5 pr-3 font-normal">
                    <span className="block font-medium">
                      {ws.name}
                      {ws.archived && ' (archived)'}
                    </span>
                    <span className="block font-mono text-sm text-fg-muted">{ws.slug}</span>
                  </th>
                  <td className="py-2 pr-3">
                    <WorkspaceCount value={ws.members} />
                  </td>
                  <td className="py-2 pr-3">
                    <WorkspaceCount value={ws.runs_this_period} />
                  </td>
                  <td className="py-2">
                    <div className="flex flex-wrap gap-2">
                      <RenameCell
                        ws={ws}
                        busy={change.isPending}
                        onRename={(name) => {
                          run({ kind: 'rename', slug: ws.slug, name });
                        }}
                      />
                      {ws.archived ? (
                        <Button
                          variant="secondary"
                          disabled={change.isPending}
                          onClick={() => {
                            run({ kind: 'archive', slug: ws.slug, archived: false });
                          }}
                        >
                          Restore<span className="sr-only"> {ws.name}</span>
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          disabled={change.isPending}
                          onClick={() => {
                            setConfirm({
                              copy: {
                                title: `Archive ${ws.name}?`,
                                description:
                                  'Its triggers stop and no new runs start. Runs, history and members stay, and you can restore it.',
                                confirm: 'Archive workspace',
                                destructive: true,
                              },
                              change: { kind: 'archive', slug: ws.slug, archived: true },
                            });
                          }}
                        >
                          Archive<span className="sr-only"> {ws.name}</span>
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <CreateSpaceDialog
        key={dialogKey}
        error={lastKind === 'create' ? change.error : null}
        kind="workspace"
        open={creating}
        orgSlug={slug}
        busy={change.isPending}
        onCancel={() => {
          setCreating(false);
        }}
        onCreate={(body) => {
          run({ kind: 'create', body }, () => {
            setCreating(false);
          });
        }}
      />
      <ConfirmDialog
        copy={confirm?.copy ?? null}
        onCancel={() => {
          setConfirm(null);
        }}
        onConfirm={() => {
          if (confirm !== null) run(confirm.change);
          setConfirm(null);
        }}
      />
    </div>
  );
}
