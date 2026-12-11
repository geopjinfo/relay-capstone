import type { JSX } from 'react';
import type { PendingApprovalSla } from '@relay/contract';
import { ICON, Users } from './icons.js';

/** A gate due within this many minutes is called out, as the preview's "soon" chip does. */
const SOON_MINUTES = 30;
/** Past this many named approvers the line counts the rest. */
const NAMES_SHOWN = 3;

const AT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** "45 s", "6 min", "3 h 58 min", "2 d 4 h": whole units, the largest two. */
export function spanText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${String(s)} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${String(m)} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 === 0 ? `${String(h)} h` : `${String(h)} h ${String(m % 60)} min`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${String(d)} d` : `${String(d)} d ${String(h % 24)} h`;
}

export type DueTone = 'plain' | 'soon' | 'over';

/** "due in 42 min", or "12 min overdue" once it has passed. */
export function dueText(dueAt: string, now: number): string {
  const left = (Date.parse(dueAt) - now) / 1000;
  return left >= 0 ? `due in ${spanText(left)}` : `${spanText(-left)} overdue`;
}

export function dueTone(dueAt: string, now: number): DueTone {
  const left = Date.parse(dueAt) - now;
  if (left < 0) return 'over';
  return left < SOON_MINUTES * 60_000 ? 'soon' : 'plain';
}

const TONE: Record<DueTone, string> = {
  plain: 'bg-subtle text-fg-muted',
  soon: 'bg-warning-subtle text-warning-text',
  over: 'bg-danger-subtle text-danger-text',
};

/** The gate's first deadline as a chip, coloured as it nears and passes (REQ-489, D-2464). */
export function DueChip(props: { dueAt: string; now: number }): JSX.Element {
  const tone = dueTone(props.dueAt, props.now);
  return (
    <span
      data-due={tone}
      title={`Due ${AT.format(new Date(props.dueAt))}`}
      className={`rounded-control px-1.5 font-mono text-xs leading-5 whitespace-nowrap ${TONE[tone]}`}
    >
      {dueText(props.dueAt, props.now)}
    </span>
  );
}

function joinOr(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} or ${names.at(-1) ?? ''}`;
}

/** Who may decide, in words: emails, then "the person named in <path>". */
function whoText(policy: NonNullable<PendingApprovalSla['policy']>): string | null {
  const named = policy.approvers.flatMap((a) => (a.email === null ? [] : [a.email]));
  const gone = policy.approvers.length - named.length;
  const shown = named.slice(0, NAMES_SHOWN);
  if (named.length > NAMES_SHOWN) shown.push(`${String(named.length - NAMES_SHOWN)} more`);
  if (gone > 0) {
    shown.push(
      gone === 1
        ? 'someone no longer in this workspace'
        : `${String(gone)} people no longer in this workspace`,
    );
  }
  if (policy.assignee_input_path !== null) {
    shown.push(`the person named in ${policy.assignee_input_path}`);
  }
  return shown.length === 0 ? null : joinOr(shown);
}

/**
 * The gate's policy in one line, as the preview's shield line: who decides and how many it takes,
 * when backups join and when it expires, reminders, and how long this workflow's gates usually
 * wait. Null when there is nothing to say.
 */
export function policyText(
  sla: PendingApprovalSla | null,
  medianSeconds: number | null,
  now: number,
): string | null {
  const parts: string[] = [];
  const policy = sla?.policy ?? null;
  if (sla !== null && policy !== null) {
    const who = whoText(policy);
    const need = policy.required_approvals;
    if (need === 1) {
      parts.push(who === null ? 'One approval from any approver.' : `One approval from ${who}.`);
    } else {
      const from = who === null ? 'any approvers' : who;
      parts.push(
        `${String(need)} approvals needed from ${from}, ${String(policy.approvals)} given.`,
      );
    }
    // Past the escalation time backups may decide, even before the api lists who they are.
    const escalated =
      sla.escalated_to.length > 0 ||
      (sla.escalates_at !== null && Date.parse(sla.escalates_at) <= now);
    if (escalated) parts.push('Escalated: backup approvers can decide now.');
    else if (sla.escalates_at !== null) {
      parts.push(`Backup approvers join ${AT.format(new Date(sla.escalates_at))}.`);
    }
    if (sla.expires_at !== null) parts.push(`Expires ${AT.format(new Date(sla.expires_at))}.`);
    if (policy.remind_every_seconds !== null) {
      parts.push(`Reminders every ${spanText(policy.remind_every_seconds)}.`);
    }
  }
  if (medianSeconds !== null) {
    parts.push(`This workflow's gates are usually decided in ${spanText(medianSeconds)}.`);
  }
  return parts.length === 0 ? null : parts.join(' ');
}

export function PolicyLine(props: {
  sla: PendingApprovalSla | null;
  medianSeconds: number | null;
  now: number;
}): JSX.Element | null {
  const text = policyText(props.sla, props.medianSeconds, props.now);
  if (text === null) return null;
  return (
    <p data-policy="" className="m-0 flex items-start gap-2 text-sm text-fg-muted">
      <Users {...ICON} className="mt-0.5 shrink-0" />
      <span>{text}</span>
    </p>
  );
}
