import type {
  OrgInvite,
  OrgMember,
  OrgMemberRemoval,
  OrgMembers,
  OrgRole,
  SwitcherWorkspace,
  WorkspaceRole,
} from '@relay/contract';
import { useRef, useState, type JSX, type SubmitEvent } from 'react';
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

const count = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

/**
 * The remove confirm from the api's impact read (REQ-733), or the reason it can't happen. Every
 * count the api reports gets a line, so nobody removes the last person who could pass a gate
 * without being told.
 */
export function removalCopy(m: OrgMember, impact: OrgMemberRemoval): ConfirmCopy | string {
  if (impact.blocked === 'protected')
    return `${who(m)} owns this organization and can't be removed. Transfer ownership first.`;
  if (impact.blocked === 'last_owner')
    return `${who(m)} is the only owner of a workspace here. Give that workspace another owner first.`;
  const { named, stalled, voted } = impact.approvals;
  const minutes = Math.max(1, Math.round(impact.undo_seconds / 60));
  const lines = [
    `${m.email} loses every workspace in this organization. Their workflows and runs stay.`,
    ...(impact.api_keys > 0
      ? [`${count(impact.api_keys, 'API key', 'API keys')} of theirs here stop working.`]
      : []),
    ...(named > 0
      ? [
          `${count(named, 'waiting approval names', 'waiting approvals name')} them, and they can't decide it any more.`,
        ]
      : []),
    ...(stalled > 0
      ? [
          `${count(stalled, 'approval', 'approvals')} can't finish without them: the other people named can't reach the count.`,
        ]
      : []),
    ...(voted > 0
      ? [`Their votes on ${count(voted, 'waiting approval', 'waiting approvals')} stay counted.`]
      : []),
    `You can undo this for ${String(minutes)} minutes, until someone else is removed.`,
  ];
  return {
    title: `Remove ${who(m)}?`,
    description: (
      <ul className="m-0 grid gap-1 pl-4">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    ),
    confirm: 'Remove member',
    destructive: true,
  };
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
  onRemove: (member: OrgMember) => void;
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
                          props.onRemove(m);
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

// The removed row (and its Remove button) is gone, so focus lands on the Undo that replaced it.
function focusOnMount(node: HTMLButtonElement | null): void {
  node?.focus();
}

const DONE: Record<OrgMemberChange['kind'], string> = {
  invite: 'Invite sent.',
  revoke: 'Invite revoked.',
  update: 'Role saved.',
  remove: 'Member removed.',
  restore: 'Member restored.',
  transfer: 'Ownership transferred.',
};

/** Admin > Organization members (REQ-732, REQ-733): org roles, workspace access, invites. */
export function OrgMembersPage(): JSX.Element {
  const orgs = useMyOrgs();
  const active = useActiveWorkspace();
  const slug = orgs.data ? currentOrgSlug(orgs.data, active) : null;
  const { members, change, checkRemoval } = useOrgMembers(slug);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<unknown>(null);
  const [removed, setRemoved] = useState<{ member: OrgMember; until: number } | null>(null);
  // The member a remove confirm is about, kept beside the confirm so Undo can name them.
  const pendingRemoval = useRef<{ member: OrgMember; until: number } | null>(null);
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

  const askRemove = (m: OrgMember): void => {
    setNotice(null);
    setCheckError(null);
    setChecking(true);
    checkRemoval(m.user_id)
      .then((impact) => {
        const copy = removalCopy(m, impact);
        if (typeof copy === 'string') {
          setNotice(copy);
          return;
        }
        const until = Date.now() + impact.undo_seconds * 1000;
        setPending({ copy, change: { kind: 'remove', userId: m.user_id } });
        pendingRemoval.current = { member: m, until };
      })
      .catch((error: unknown) => {
        setCheckError(error);
      })
      .finally(() => {
        setChecking(false);
      });
  };

  const confirmPending = (): void => {
    if (pending === null) return;
    const c = pending.change;
    const removal = pendingRemoval.current;
    pendingRemoval.current = null;
    if (c.kind !== 'remove' || removal === null) {
      run(c);
      return;
    }
    setNotice(null);
    change.mutate(c, {
      onSuccess: () => {
        // The api keeps one undo per org: this removal ends the earlier one's.
        setRemoved(removal);
      },
    });
  };

  const undoRemoval = (): void => {
    if (removed === null || change.isPending) return;
    const { member } = removed;
    if (Date.now() > removed.until) {
      setRemoved(null);
      setNotice(`The time to undo removing ${who(member)} has passed.`);
      return;
    }
    setNotice(null);
    change.mutate(
      { kind: 'restore', userId: member.user_id },
      {
        onSuccess: () => {
          setRemoved(null);
          setNotice(`${who(member)} is back, with their roles and API keys.`);
        },
        onError: (error) => {
          // Nothing left to undo: the window closed or another removal came after.
          if (error instanceof ApiError && error.status === 404) setRemoved(null);
        },
      },
    );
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
      {removed !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="m-0">Removed {who(removed.member)}.</p>
          <Button variant="secondary" ref={focusOnMount} onClick={undoRemoval}>
            Undo<span className="sr-only"> removing {removed.member.email}</span>
          </Button>
        </div>
      )}
      {change.error !== null && <ErrorBanner error={change.error} />}
      {checkError !== null && <ErrorBanner error={checkError} />}
      <Roster
        data={members.data}
        workspaceNames={names}
        busy={change.isPending || checking}
        isOwner={isOwner}
        onChange={run}
        onConfirm={(copy, c) => {
          pendingRemoval.current = null;
          setPending({ copy, change: c });
        }}
        onRemove={askRemove}
      />
      <InviteForm workspaces={workspaces} busy={change.isPending} onInvite={run} />
      <ConfirmDialog
        copy={pending?.copy ?? null}
        onCancel={() => {
          pendingRemoval.current = null;
          setPending(null);
        }}
        onConfirm={() => {
          confirmPending();
          setPending(null);
        }}
      />
    </div>
  );
}
