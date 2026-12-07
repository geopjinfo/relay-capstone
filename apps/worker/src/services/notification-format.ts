import {
  SLACK_APPROVE_ACTION,
  SLACK_REASON_ACTION,
  SLACK_REJECT_ACTION,
  SlackButtonValue,
  TEAMS_APPROVE,
  TEAMS_REASON_INPUT,
  TEAMS_REJECT,
} from '@relay/contract';
import type { ClaimedDelivery } from '@relay/db';

type Kind = ClaimedDelivery['kind'];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const record = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});

/**
 * Ids and codes come from definitions and run data. Keeping only plain id characters means no
 * chat markup (Slack `<!channel>`, links, Markdown) can ride along into the message. Dots go too,
 * so an id like `pay.evil-example.com` can't become an auto-linked bare domain.
 */
const plain = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v.replace(/[^\w:-]/g, '_').slice(0, 100) : null;

/** One line for a person, from a delivery's stored payload (REQ-440). */
export function notificationText(payload: unknown): string {
  const body = record(payload);
  if (body.type === 'notification.test')
    return 'Test notification from Relay: this channel is connected.';
  const data = record(body.data);
  const run = plain(data.run_id) ?? 'unknown';
  const workflow = plain(data.workflow_id) ?? 'unknown';
  const node = plain(data.current_node_id);
  const at = node === null ? '' : ` at step ${node}`;
  const subject = `Run ${run} of workflow ${workflow}`;
  switch (data.to_status) {
    case 'failed': {
      const code = plain(data.error_code);
      return `${subject} failed${at}${code === null ? '' : ` (${code})`}.`;
    }
    case 'waiting_approval':
      return `${subject} is waiting for approval${at}.`;
    default:
      return `${subject} is now ${plain(data.to_status) ?? 'unknown'}.`;
  }
}

/** The run and gate node a waiting-for-approval event names, for an email's links (REQ-464). */
export function approvalGateOf(payload: unknown): { runId: string; nodeId: string } | null {
  const gate = gateOf(payload);
  return gate === null ? null : { runId: gate.r, nodeId: gate.n };
}

/** The run and gate a waiting-for-approval event names, when both are usable as a button value. */
function gateOf(payload: unknown): SlackButtonValue | null {
  const body = record(payload);
  // The event type, not only the status, so no other event that carries the status gets buttons.
  if (body.type !== 'run.waiting_approval') return null;
  const data = record(body.data);
  if (data.to_status !== 'waiting_approval') return null;
  const value = SlackButtonValue.safeParse({ r: data.run_id, n: data.current_node_id });
  return value.success ? value.data : null;
}

/**
 * A pending approval as a Slack message people can act on (REQ-461 part three, D-1354): the
 * line, a reason box and Approve and Reject buttons. A press goes to the Slack app's
 * interactivity URL, which the api checks and decides as the person's linked Relay user. All
 * text is plain_text, so nothing from run data is read as markup.
 */
function slackApproval(text: string, gate: SlackButtonValue): Record<string, unknown> {
  const value = JSON.stringify(gate);
  return {
    text,
    blocks: [
      { type: 'section', text: { type: 'plain_text', text } },
      {
        type: 'input',
        optional: true,
        label: { type: 'plain_text', text: 'Reason (needed to reject)' },
        element: {
          type: 'plain_text_input',
          action_id: SLACK_REASON_ACTION,
          multiline: true,
          max_length: 1_000,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: SLACK_APPROVE_ACTION,
            style: 'primary',
            text: { type: 'plain_text', text: 'Approve' },
            value,
          },
          {
            type: 'button',
            action_id: SLACK_REJECT_ACTION,
            style: 'danger',
            text: { type: 'plain_text', text: 'Reject' },
            value,
          },
        ],
      },
    ],
  };
}

/** One Adaptive Card as a Bot Framework message activity, the shape both Teams paths take. */
function teamsMessage(card: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          ...card,
        },
      },
    ],
  };
}

/**
 * A pending approval as a card Relay's Teams bot posts (REQ-462 part two, D-1356): the line, a
 * reason box and Approve and Reject buttons. Each button submits `{relay, r, n}` plus the reason
 * to the bot's messaging endpoint, which only a bot-sent card can do.
 */
function teamsApproval(text: string, gate: SlackButtonValue): Record<string, unknown> {
  return teamsMessage({
    body: [
      { type: 'TextBlock', text, wrap: true },
      {
        type: 'Input.Text',
        id: TEAMS_REASON_INPUT,
        label: 'Reason (needed to reject)',
        isMultiline: true,
        maxLength: 1_000,
      },
    ],
    actions: [
      {
        type: 'Action.Submit',
        title: 'Approve',
        style: 'positive',
        data: { relay: TEAMS_APPROVE, ...gate },
      },
      {
        type: 'Action.Submit',
        title: 'Reject',
        style: 'destructive',
        data: { relay: TEAMS_REJECT, ...gate },
      },
    ],
  });
}

export interface RenderOptions {
  /** RELAY_SLACK_APPROVALS: a Slack channel's pending approval comes with buttons (REQ-461). */
  readonly slackApprovals?: boolean;
}

/**
 * The bytes an endpoint gets: the stored Standard Webhooks body as is, or a chat message. Slack
 * incoming webhooks take `{text}`, or Block Kit with buttons for a pending approval when Slack
 * approvals are on; Teams workflow webhooks take a message with one Adaptive Card, and Relay's
 * Teams bot the same message, with buttons on a pending approval.
 */
export function renderBody(kind: Kind, payload: unknown, opts: RenderOptions = {}): string {
  switch (kind) {
    case 'standard':
      return JSON.stringify(payload);
    case 'slack': {
      const text = notificationText(payload);
      const gate = opts.slackApprovals === true ? gateOf(payload) : null;
      return JSON.stringify(gate === null ? { text } : slackApproval(text, gate));
    }
    // The sender emails the plain line itself (REQ-463); this is never posted anywhere.
    case 'email':
      return notificationText(payload);
    case 'teams':
      return JSON.stringify(
        teamsMessage({
          body: [{ type: 'TextBlock', text: notificationText(payload), wrap: true }],
        }),
      );
    // Only the bot's own card can carry buttons; every other event is the same one-line card.
    case 'teams_bot': {
      const text = notificationText(payload);
      const gate = gateOf(payload);
      return JSON.stringify(
        gate === null
          ? teamsMessage({ body: [{ type: 'TextBlock', text, wrap: true }] })
          : teamsApproval(text, gate),
      );
    }
  }
}
