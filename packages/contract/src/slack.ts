import { z } from 'zod';
import { Timestamp } from './common.js';

// Production profile only, behind RELAY_SLACK_APPROVALS (REQ-461).

/** Slack team and user ids: upper-case letters and digits, as Slack issues them. */
export const SlackId = z.string().regex(/^[A-Z0-9]{1,32}$/);

/**
 * The approval message the worker posts to a Slack channel (REQ-461 part three): the buttons'
 * and the reason box's action ids, and the buttons' value. The value names the run and the gate
 * node, never an approval id; the api decides the run's pending approval at that node.
 */
export const SLACK_APPROVE_ACTION = 'relay_approve';
export const SLACK_REJECT_ACTION = 'relay_reject';
export const SLACK_REASON_ACTION = 'relay_reason';
export const SlackButtonValue = z.strictObject({
  r: z.string().regex(/^run_[A-Za-z0-9_-]{1,100}$/),
  n: z.string().min(1).max(200),
});
export type SlackButtonValue = z.infer<typeof SlackButtonValue>;

/** The one-time code from the link Slack offers an unlinked user: 32 random bytes, base64url. */
export const SlackLinkCode = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const SlackLinkRequest = z.strictObject({
  code: SlackLinkCode.describe('The code from the link Relay posted to you in Slack'),
});

/**
 * Spends a code. The console sends the account its preview showed, so a code that would link
 * another account than the one the person confirmed is refused instead (REQ-461 part three).
 */
export const SlackLinkConfirm = z
  .strictObject({
    code: SlackLinkRequest.shape.code,
    slack_team_id: SlackId.optional().describe('The Slack team the preview showed'),
    slack_user_id: SlackId.optional().describe('The Slack user the preview showed'),
  })
  .refine((b) => (b.slack_team_id === undefined) === (b.slack_user_id === undefined), {
    error: 'slack_team_id and slack_user_id go together',
    path: ['slack_user_id'],
  });

export const SlackLink = z.strictObject({
  slack_team_id: SlackId,
  slack_user_id: SlackId,
  linked_at: Timestamp,
});

/** Whose Slack account a code would link: shown for the person to confirm before linking. */
export const SlackLinkPreview = z.strictObject({
  slack_team_id: SlackId,
  slack_user_id: SlackId,
  slack_user_name: z.string().describe('The Slack username, as plain text; display only'),
  slack_team_domain: z.string().describe("The Slack workspace's domain; display only"),
  expires_at: Timestamp,
});

export const SlackLinkList = z.strictObject({ links: z.array(SlackLink) });

export const SlackLinkParams = z.strictObject({ teamId: SlackId, slackUserId: SlackId });

export type SlackLinkRequest = z.infer<typeof SlackLinkRequest>;
export type SlackLinkConfirm = z.infer<typeof SlackLinkConfirm>;
export type SlackLink = z.infer<typeof SlackLink>;
export type SlackLinkList = z.infer<typeof SlackLinkList>;
export type SlackLinkPreview = z.infer<typeof SlackLinkPreview>;
export type SlackLinkParams = z.infer<typeof SlackLinkParams>;
