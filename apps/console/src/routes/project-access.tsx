import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, ProjectGrant, ProjectGrantRole, WorkspaceMembers } from '@relay/contract';
import { useEffect, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { useApi } from '../api/api-context.js';
import { listProjectGrants, removeProjectGrant, setProjectGrant } from '../api/endpoints.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { queryKeys } from '../hooks/query-keys.js';

const CONTROL = 'min-h-8 rounded-control border border-border-strong bg-surface px-2';
const NONE = '';
const CAPS: readonly ProjectGrantRole[] = ['viewer', 'approver', 'editor'];

function grantRole(value: FormDataEntryValue | null): ProjectGrantRole | undefined {
  return CAPS.find((role) => role === value);
}

function CapField({ label, value }: { label?: string; value: ProjectGrantRole }): JSX.Element {
  return (
    <select
      name="role"
      {...(label === undefined ? {} : { 'aria-label': label })}
      defaultValue={value}
      className={CONTROL}
    >
      {CAPS.map((role) => (
        <option key={role} value={role}>
          {role}
        </option>
      ))}
    </select>
  );
}

/**
 * Who is capped inside one project (REQ-451). A cap lowers a member's workspace role here and in
 * every project inside; admins and owners are never capped, so the add form leaves them out. The
 * list only loads once the section is opened, since most admins never look.
 */
export function ProjectAccess({ project }: { project: Project }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="mt-2"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
    >
      <summary className="cursor-pointer text-sm">Access for {project.name}</summary>
      {open && <AccessList project={project} />}
    </details>
  );
}

function AccessList({ project }: { project: Project }): JSX.Element {
  const { client } = useApi();
  // Its own status line, so feedback stays beside the section instead of the top of the page.
  // An object, so the same words twice still move focus and are announced again.
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (notice !== null) status.current?.focus();
  }, [notice]);
  const onNotice = (text: string): void => {
    setNotice({ text });
  };
  const cache = useQueryClient();
  const queryKey = queryKeys.projectGrants(project.id);
  const grants = useQuery({
    queryKey,
    queryFn: ({ signal }) => listProjectGrants(client, project.id, signal),
  });
  const members = useQuery({
    queryKey: queryKeys.members(),
    queryFn: async ({ signal }) =>
      (
        await client.request<WorkspaceMembers>('/workspace/members', {
          signal,
          cookieOnly: true,
        })
      ).body,
  });
  // A refusal often means a member's role or the tree changed elsewhere, so reread both.
  const reread = (): Promise<unknown> =>
    Promise.all([
      cache.invalidateQueries({ queryKey }),
      cache.invalidateQueries({ queryKey: queryKeys.members() }),
    ]);
  const settled = async (text: string): Promise<void> => {
    await Promise.all([
      cache.invalidateQueries({ queryKey }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
    onNotice(text);
  };
  const save = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: ProjectGrantRole }) =>
      setProjectGrant(client, project.id, userId, role),
    onError: reread,
    onSuccess: (grant) => settled(`${grant.email} is capped at ${grant.role} in ${project.name}.`),
  });
  const remove = useMutation({
    mutationFn: (grant: ProjectGrant) => removeProjectGrant(client, project.id, grant.user_id),
    onError: reread,
    onSuccess: (_data, grant) => settled(`Removed the cap on ${grant.email} in ${project.name}.`),
  });

  function start(): void {
    setNotice(null);
    save.reset();
    remove.reset();
  }

  function submitChange(event: SubmitEvent<HTMLFormElement>, grant: ProjectGrant): void {
    event.preventDefault();
    const role = grantRole(new FormData(event.currentTarget).get('role'));
    start();
    if (role === undefined) throw new Error(`Unknown cap for ${grant.email}`);
    if (role === grant.role) {
      onNotice(`No changes to ${grant.email}.`);
      return;
    }
    save.mutate({ userId: grant.user_id, role });
  }

  function submitAdd(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const userId = fields.get('member');
    const role = grantRole(fields.get('role'));
    start();
    if (typeof userId !== 'string' || userId === NONE || role === undefined) {
      onNotice('Pick a member to cap.');
      return;
    }
    save.mutate(
      { userId, role },
      {
        onSuccess: () => {
          form.reset();
        },
      },
    );
  }

  if (grants.isPending || members.isPending) return <Loading />;
  if (grants.data === undefined)
    return <ErrorBanner error={grants.error} onRetry={() => void grants.refetch()} />;
  if (members.data === undefined)
    return <ErrorBanner error={members.error} onRetry={() => void members.refetch()} />;

  const capped = new Set(grants.data.map((grant) => grant.user_id));
  const choices = members.data.members.filter(
    (member) => member.role !== 'admin' && member.role !== 'owner' && !capped.has(member.user_id),
  );
  const pending = save.isPending || remove.isPending;
  const error = save.error ?? remove.error;

  return (
    <div className="mt-2 grid gap-2">
      <p className="m-0 text-sm text-fg-muted">
        A cap lowers a member&apos;s role in this project and every project inside it. A cap set
        higher up still applies here. Admins and owners are never capped.
      </p>
      {notice !== null && (
        <p role="status" ref={status} tabIndex={-1} className="m-0 text-sm">
          {notice.text}
        </p>
      )}
      {error !== null && <ErrorBanner error={error} />}
      {grants.data.length === 0 ? (
        <p className="m-0 text-sm">No caps in {project.name}.</p>
      ) : (
        <ul aria-label={`Caps in ${project.name}`} className="m-0 grid list-none gap-2 p-0">
          {grants.data.map((grant) => (
            <li key={grant.user_id}>
              <form
                // A new key after a save resets the select to what the api now holds.
                key={grant.role}
                aria-label={`Cap for ${grant.email}`}
                onSubmit={(event) => {
                  submitChange(event, grant);
                }}
                className="flex flex-wrap items-center gap-2"
              >
                <span>{grant.email}</span>
                <CapField label={`Role cap for ${grant.email}`} value={grant.role} />
                <Button type="submit" variant="secondary" disabled={pending}>
                  Save
                </Button>
                <Button
                  variant="secondary"
                  disabled={pending}
                  onClick={() => {
                    start();
                    remove.mutate(grant);
                  }}
                >
                  Remove cap
                </Button>
              </form>
            </li>
          ))}
        </ul>
      )}
      {choices.length > 0 && (
        <form
          aria-label={`Add a cap in ${project.name}`}
          onSubmit={submitAdd}
          className="flex flex-wrap items-end gap-2"
        >
          <label className="grid gap-1 text-sm">
            Member
            <select name="member" defaultValue={NONE} className={CONTROL}>
              <option value={NONE}>Choose a member</option>
              {choices.map((member) => (
                <option key={member.user_id} value={member.user_id}>
                  {`${member.email} (${member.role})`}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 text-sm">
            Cap
            <CapField value="viewer" />
          </label>
          <Button type="submit" disabled={pending}>
            Add cap
          </Button>
        </form>
      )}
    </div>
  );
}
