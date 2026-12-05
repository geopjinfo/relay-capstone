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

/**
 * The bytes an endpoint gets: the stored Standard Webhooks body as is, or a chat message. Slack
 * incoming webhooks take `{text}`; Teams workflow webhooks take a message with one Adaptive Card.
 */
export function renderBody(kind: Kind, payload: unknown): string {
  switch (kind) {
    case 'standard':
      return JSON.stringify(payload);
    case 'slack':
      return JSON.stringify({ text: notificationText(payload) });
    // The sender emails the plain line itself (REQ-463); this is never posted anywhere.
    case 'email':
      return notificationText(payload);
    case 'teams':
      return JSON.stringify({
        type: 'message',
        attachments: [
          {
            contentType: 'application/vnd.microsoft.card.adaptive',
            contentUrl: null,
            content: {
              $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
              type: 'AdaptiveCard',
              version: '1.4',
              body: [{ type: 'TextBlock', text: notificationText(payload), wrap: true }],
            },
          },
        ],
      });
  }
}
