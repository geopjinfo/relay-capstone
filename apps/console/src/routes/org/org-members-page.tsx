import type {
  OrgInvite,
  OrgMember,
  OrgMembers,
  OrgRole,
  SwitcherWorkspace,
  WorkspaceRole,
} from '@relay/contract';
import { useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ConfirmDialog, type ConfirmCopy } from '../../components/confirm-dialog.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { Time } from '../../components/time.js';
import {
  currentOrgSlug,
  useActiveWorkspace,
  useMyOrgs,
  useOrgMembers,
  type OrgMemberChange,
} from '../../hooks/use-org-settings.js';
import { SETTINGS_CARD } from '../settings-controls.js';

const CONTROL = 'min-h-8 rounded-control border border-border-strong bg-surface px-2';
const GRANTABLE: ReadonlyArray<Exclude<OrgRole, 'owner'>> = ['member', 'admin'];
const WS_ROLES: readonly WorkspaceRole[] = ['viewer', 'approver', 'editor', 'admin'];

const who = (m: OrgMember): string => m.display_name ?? m.email;

function isGrantable(value: string): value is Exclude<OrgRole, 'owner'> {
  return value === 'member' || value === 'admin';
}
function isWorkspaceRole(value: string): value is WorkspaceRole {
  return WS_ROLES.some((r) => r === value);
}

/** The workspace roles picked on the invite form; a workspace left on "No access" is skipped. */
export function pickedGrants(
  fields: FormData,
  workspaces: readonly SwitcherWorkspace[],
): Array<{ workspace_id: string; role: WorkspaceRole }> {
  return workspaces.flatMap((ws) => {
    const role = fields.get(`ws-${ws.id}`);
    return typeof role === 'string' && isWorkspaceRole(role) ? [{ workspace_id: ws.id, role }] : [];
  });
}

function InviteForm(props: {
  workspaces: readonly SwitcherWorkspace[];
  busy: boolean;
  onInvite: (change: OrgMemberChange, sent: () => void) => void;
}): JSX.Element {
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const email = fields.get('email');
    const role = fields.get('org_role');
    if (typeof email !== 'string' || typeof role !== 'string' || !isGrantable(role)) return;
    // Cleared only once the api took it, so a refused invite keeps what was typed.
    props.onInvite(
      {
        kind: 'invite',
        invite: {
          email: email.trim(),
          org_role: role,
          workspaces: pickedGrants(fields, props.workspaces),
        },
      },
      () => {
        form.reset();
      },
    );
  };
  return (
    <form onSubmit={submit} className={SETTINGS_CARD} aria-label="Invite to the organization">
      <h2 className="m-0 text-base">Invite people</h2>
      <label className="grid gap-1">
        Email
        <input name="email" type="email" required maxLength={254} className={CONTROL} />
      </label>
      <label className="grid gap-1">
        Organization role
        <select name="org_role" defaultValue="member" className={CONTROL}>
          {GRANTABLE.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </label>
      {props.workspaces.length > 0 && (
        <fieldset className="grid gap-2">
          <legend>Workspace access</legend>
          {props.workspaces.map((ws) => (
            <label key={ws.id} className="flex flex-wrap items-center justify-between gap-2">
              {ws.name}
              <select name={`ws-${ws.id}`} defaultValue="" className={CONTROL}>
                <option value="">No access</option>
                {WS_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </fieldset>
      )}
      <p className="m-0 text-sm text-fg-muted">
        They get an email with a link that works for 7 days.
      </p>
      <Button type="submit" className="justify-self-start" disabled={props.busy}>
        Send invite
      </Button>
    </form>
  );
}

/** How much of an invite's life is left, as the meter shows it (REQ-732, D-2297). */
export function inviteLife(
  invite: { created_at: string; expires_at: string },
  now: number,
): { total: number; left: number } {
  const start = Date.parse(invite.created_at);
  const end = Date.parse(invite.expires_at);
  const total = Math.max(1, end - start);
  return { total, left: Math.min(total, Math.max(0, end - now)) };
}

function InviteLifeMeter(props: { invite: OrgInvite; now: number }): JSX.Element {
  const life = inviteLife(props.invite, props.now);
  // Native meter, no inline style: amber once under a quarter of its life is left.
  return (
    <meter
      aria-label={`Time left on the invite for ${props.invite.email}`}
      className="mt-1 block h-1.5 w-32"
      min={0}
      max={life.total}
      low={life.total * 0.25}
      optimum={life.total}
      value={life.left}
    />
  );
}

function Roster(props: {
  data: OrgMembers;
  workspaceNames: ReadonlyMap<string, string>;
  busy: boolean;
  isOwner: boolean;
  onChange: (change: OrgMemberChange) => void;
  onConfirm: (copy: ConfirmCopy, change: OrgMemberChange) => void;
}): JSX.Element {
  const { data } = props;
  // Read once per mount: the meter is a glance at how long is left, not a ticking clock.
  const [now] = useState(() => Date.now());
  return (
    <div className="table-scroll" role="region" aria-label="Members and invites" tabIndex={0}>
      <table className="w-full border-collapse text-left">
        <thead>
          <tr>
            <th scope="col">Person</th>
            <th scope="col">Organization role</th>
            <th scope="col">Workspaces</th>
            <th scope="col">Two-step</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {data.members.map((m) => {
            const self = m.user_id === data.current_user_id;
            const editable = m.org_role !== 'owner' && !self;
            return (
              <tr key={m.user_id} className="border-t border-border">
                <th scope="row" className="py-2 pr-3 font-normal">
                  <span className="block font-medium">
                    {who(m)}
                    {self && ' (you)'}
                  </span>
                  <span className="block break-all text-sm text-fg-muted">{m.email}</span>
                </th>
                <td className="py-2 pr-3">
                  {editable ? (
                    <select
                      aria-label={`Organization role for ${m.email}`}
                      value={m.org_role}
                      disabled={props.busy}
                      className={CONTROL}
                      onChange={(event) => {
                        const role = event.target.value;
                        if (isGrantable(role))
                          props.onChange({
                            kind: 'update',
                            userId: m.user_id,
                            update: { org_role: role },
                          });
                      }}
                    >
                      {GRANTABLE.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  ) : (
                    m.org_role
                  )}
                </td>
                <td className="py-2 pr-3 text-sm">
                  {m.workspaces.length === 0
                    ? 'None'
                    : m.workspaces
                        .map(
                          (w) =>
                            `${props.workspaceNames.get(w.workspace_id) ?? w.workspace_id} (${w.role})`,
                        )
                        .join(', ')}
                </td>
                <td className="py-2 pr-3">{m.totp_enabled ? 'On' : 'Off'}</td>
                <td className="py-2">
                  <div className="flex flex-wrap gap-2">
                    {editable && (
                      <Button
                        variant="secondary"
                        disabled={props.busy}
                        onClick={() => {
                          props.onConfirm(
                            {
                              title: `Remove ${who(m)}?`,
                              description: `${m.email} loses every workspace in this organization, and their API keys here stop working. Their workflows and runs stay.`,
                              confirm: 'Remove member',
                              destructive: true,
                            },
                            { kind: 'remove', userId: m.user_id },
                          );
                        }}
                      >
                        Remove<span className="sr-only"> {m.email}</span>
                      </Button>
                    )}
                    {props.isOwner && !self && m.org_role !== 'owner' && (
                      <Button
                        variant="ghost"
                        disabled={props.busy}
                        onClick={() => {
                          props.onConfirm(
                            {
                              title: `Make ${who(m)} the owner?`,
                              description:
                                'You become an admin. Only the new owner can hand ownership back.',
                              confirm: 'Transfer ownership',
                              destructive: true,
                              typeToConfirm: m.email,
                            },
                            { kind: 'transfer', userId: m.user_id },
                          );
                        }}
                      >
                        Make owner<span className="sr-only">: {m.email}</span>
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
          {data.invites.map((inv) => (
            <tr key={inv.id} className="border-t border-border">
              <th scope="row" className="py-2 pr-3 font-normal">
                <span className="block font-medium break-all">{inv.email}</span>
                <span className="block text-sm text-fg-muted">
                  Invited by {inv.invited_by}, expires <Time value={inv.expires_at} />
                </span>
                <InviteLifeMeter invite={inv} now={now} />
              </th>
              <td className="py-2 pr-3">{inv.org_role}</td>
              <td className="py-2 pr-3 text-sm">{inv.workspaces.length} workspaces</td>
              <td className="py-2 pr-3">Pending</td>
              <td className="py-2">
                <Button
                  variant="secondary"
                  disabled={props.busy}
                  onClick={() => {
                    props.onChange({ kind: 'revoke', inviteId: inv.id });
                  }}
                >
                  Revoke<span className="sr-only"> invite for {inv.email}</span>
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const DONE: Record<OrgMemberChange['kind'], string> = {
  invite: 'Invite sent.',
  revoke: 'Invite revoked.',
  update: 'Role saved.',
  remove: 'Member removed.',
  transfer: 'Ownership transferred.',
};

/** Admin > Organization members (REQ-732, REQ-733): org roles, workspace access, invites. */
export function OrgMembersPage(): JSX.Element {
  const orgs = useMyOrgs();
  const active = useActiveWorkspace();
  const slug = orgs.data ? currentOrgSlug(orgs.data, active) : null;
  const { members, change } = useOrgMembers(slug);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<{ copy: ConfirmCopy; change: OrgMemberChange } | null>(
    null,
  );

  const run = (c: OrgMemberChange, done?: () => void): void => {
    setNotice(null);
    change.mutate(c, {
      onSuccess: () => {
        setNotice(DONE[c.kind]);
        done?.();
      },
    });
  };

  if (orgs.isPending || (slug !== null && members.isPending)) return <Loading />;
  if (orgs.isError) return <ErrorBanner error={orgs.error} onRetry={() => void orgs.refetch()} />;
  if (members.error instanceof ApiError && members.error.status === 403)
    return <p>Only organization owners and admins can manage its members.</p>;
  if (members.isError)
    return <ErrorBanner error={members.error} onRetry={() => void members.refetch()} />;
  if (slug === null || !members.data)
    return (
      <p>
        Organization members need a Relay version with organizations. Until then, manage people in
        Members.
      </p>
    );

  const org = orgs.data?.orgs.find((o) => o.slug === slug);
  const workspaces = org?.workspaces.filter((w) => !w.archived) ?? [];
  const names = new Map(workspaces.map((w) => [w.id, w.name] as const));
  const isOwner = org?.role === 'owner';

  return (
    <div className="grid gap-3">
      {/* Always mounted, so the text that arrives in it is announced. */}
      <p role="status" className="m-0 empty:hidden">
        {notice}
      </p>
      {change.error !== null && <ErrorBanner error={change.error} />}
      <Roster
        data={members.data}
        workspaceNames={names}
        busy={change.isPending}
        isOwner={isOwner}
        onChange={run}
        onConfirm={(copy, c) => {
          setPending({ copy, change: c });
        }}
      />
      <InviteForm workspaces={workspaces} busy={change.isPending} onInvite={run} />
      <ConfirmDialog
        copy={pending?.copy ?? null}
        onCancel={() => {
          setPending(null);
        }}
        onConfirm={() => {
          if (pending !== null) run(pending.change);
          setPending(null);
        }}
      />
    </div>
  );
}
