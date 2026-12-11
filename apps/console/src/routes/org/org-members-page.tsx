import type {
  OrgInvite,
  OrgMember,
  OrgMemberRemoval,
  OrgMembers,
  OrgRole,
  SwitcherOrg,
  SwitcherWorkspace,
  WorkspaceRole,
} from '@relay/contract';
import { useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ConfirmDialog, type ConfirmCopy } from '../../components/confirm-dialog.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { Panel } from '../../components/panel.js';
import { Time } from '../../components/time.js';
import { Avatar } from '../../components/user-menu.js';
import { SETTINGS_CARD } from '../settings-controls.js';
import {
  currentOrgSlug,
  useActiveWorkspace,
  useMakeOrgTeam,
  useMyOrgs,
  useOrgMembers,
  useRemovalUndo,
  useSlugState,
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
      ? [
          impact.api_keys === 1
            ? '1 API key of theirs here stops working.'
            : `${String(impact.api_keys)} API keys of theirs here stop working.`,
        ]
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

function MakeTeamCard(props: {
  org: SwitcherOrg;
  busy: boolean;
  error: unknown;
  onMakeTeam: (body: { name: string; slug: string }) => void;
}): JSX.Element {
  const [slug, setSlug] = useState(props.org.slug);
  const slugState = useSlugState('org', slug, null);
  const slugOk = slug === props.org.slug || slugState === 'available';
  const slugProblem = slugOk
    ? null
    : slugState === 'checking'
      ? 'Checking address…'
      : slugState === 'taken'
        ? 'That address is taken.'
        : slugState === 'reserved'
          ? 'That address is reserved.'
          : 'Use 3-40 lower-case letters, digits or hyphens.';
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!slugOk) return;
    const fields = new FormData(event.currentTarget);
    const name = fields.get('name');
    if (typeof name !== 'string') return;
    props.onMakeTeam({ name: name.trim(), slug });
  };
  return (
    <form onSubmit={submit} className={SETTINGS_CARD} aria-label="Make this a team">
      <h2 className="m-0 text-base">Make this a team</h2>
      <p className="m-0 text-sm text-fg-muted">
        Give this personal organization a team name and address before inviting people.
      </p>
      <label className="grid gap-1">
        Name
        <input
          name="name"
          required
          maxLength={120}
          defaultValue={props.org.name}
          className={CONTROL}
        />
      </label>
      <label className="grid gap-1">
        Address
        <input
          name="slug"
          required
          maxLength={40}
          value={slug}
          aria-invalid={!slugOk}
          aria-describedby={slugProblem === null ? undefined : 'make-team-slug-status'}
          className={CONTROL}
          onChange={(event) => {
            setSlug(event.target.value);
          }}
        />
      </label>
      <p id="make-team-slug-status" className="m-0 text-sm text-fg-muted">
        {slugProblem ?? 'This address is available.'}
      </p>
      <p className="m-0 text-sm text-fg-muted">
        Once someone joins, owners and admins need two-step sign-in.
      </p>
      {props.error !== null && <ErrorBanner error={props.error} />}
      <Button type="submit" className="justify-self-start" disabled={props.busy || !slugOk}>
        Make it a team
      </Button>
    </form>
  );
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
    <Panel titleId="org-invite" title="Invite people">
      <form onSubmit={submit} className="grid gap-3" aria-label="Invite to the organization">
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid min-w-0 flex-[1_1_16rem] gap-1 text-sm">
            Email
            <input name="email" type="email" required maxLength={254} className={CONTROL} />
          </label>
          <label className="grid gap-1 text-sm">
            Organization role
            <select name="org_role" defaultValue="member" className={CONTROL}>
              {GRANTABLE.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
        </div>
        {props.workspaces.length > 0 && (
          <fieldset className="m-0 grid gap-2 border-0 p-0">
            <legend className="mb-2 label-caps text-fg-subtle">Workspace access</legend>
            <div className="grid gap-2 sm:grid-cols-[repeat(auto-fill,minmax(14rem,1fr))]">
              {props.workspaces.map((ws) => (
                <label
                  key={ws.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border px-3 py-2 text-sm"
                >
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
            </div>
          </fieldset>
        )}
        <p className="m-0 text-sm text-fg-muted">
          They get an email with a link that works for 7 days.
        </p>
        <Button type="submit" className="justify-self-start" disabled={props.busy}>
          Send invite
        </Button>
      </form>
    </Panel>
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
  const people = data.members.length === 1 ? '1 person' : `${String(data.members.length)} people`;
  const invites =
    data.invites.length === 0
      ? ''
      : ` · ${String(data.invites.length)} pending invite${data.invites.length === 1 ? '' : 's'}`;
  return (
    <Panel
      titleId="org-roster"
      title="Members"
      flush
      actions={<span className="text-sm text-fg-subtle">{people + invites}</span>}
    >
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
                  <th scope="row" className="py-2.5 pr-3 font-normal">
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Avatar name={who(m)} />
                      <span className="min-w-0">
                        <span className="block font-medium">
                          {who(m)}
                          {self && ' (you)'}
                        </span>
                        <span className="block break-all text-sm text-fg-muted">{m.email}</span>
                      </span>
                    </span>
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
                <th scope="row" className="py-2.5 pr-3 font-normal">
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
    </Panel>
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
  const makeTeam = useMakeOrgTeam(slug);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<unknown>(null);
  const undo = useRemovalUndo(slug);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<{ copy: ConfirmCopy; change: OrgMemberChange } | null>(
    null,
  );

  const run = (c: OrgMemberChange, done?: () => void): void => {
    setNotice(null);
    change.mutate(c, {
      onSuccess: () => {
        // A removal says so beside its Undo instead.
        setNotice(c.kind === 'remove' ? null : DONE[c.kind]);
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
        // Only the window's length goes with the confirm; it starts when the delete succeeds.
        const offer = { who: who(m), email: m.email, seconds: impact.undo_seconds };
        setPending({ copy, change: { kind: 'remove', userId: m.user_id, undo: offer } });
      })
      .catch((error: unknown) => {
        setCheckError(error);
      })
      .finally(() => {
        setChecking(false);
      });
  };

  const undoRemoval = (): void => {
    const offer = undo.offer;
    if (offer === null || change.isPending) return;
    if (Date.now() > offer.until) {
      undo.drop();
      setNotice(`The time to undo removing ${offer.who} has passed.`);
      return;
    }
    setNotice(null);
    change.mutate(
      { kind: 'restore', userId: offer.userId },
      {
        onSuccess: () => {
          setNotice(`${offer.who} is back, with their roles and API keys.`);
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
      {undo.offer !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="m-0">Removed {undo.offer.who}.</p>
          <Button variant="secondary" ref={focusOnMount} onClick={undoRemoval}>
            Undo<span className="sr-only"> removing {undo.offer.email}</span>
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
          setPending({ copy, change: c });
        }}
        onRemove={askRemove}
      />
      {org?.personal === true && isOwner && (
        <MakeTeamCard
          org={org}
          busy={makeTeam.isPending}
          error={makeTeam.error}
          onMakeTeam={(body) => {
            makeTeam.mutate(body, {
              onSuccess: () => {
                setNotice('Organization is ready for teammates.');
              },
            });
          }}
        />
      )}
      {org?.personal === true ? (
        <p className="m-0 text-sm text-fg-muted">
          {isOwner
            ? 'Make this personal organization a team before inviting people.'
            : 'Only the owner can make this personal organization a team and invite people.'}
        </p>
      ) : (
        <InviteForm workspaces={workspaces} busy={change.isPending} onInvite={run} />
      )}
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
