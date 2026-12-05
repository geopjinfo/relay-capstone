import { z } from 'zod';
import { Timestamp } from './common.js';

// Production profile only, behind RELAY_SLACK_APPROVALS (REQ-461).

/** Slack team and user ids: upper-case letters and digits, as Slack issues them. */
export const SlackId = z.string().regex(/^[A-Z0-9]{1,32}$/);

/** The one-time code from the link Slack offers an unlinked user: 32 random bytes, base64url. */
export const SlackLinkCode = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const SlackLinkRequest = z.strictObject({
  code: SlackLinkCode.describe('The code from the link Relay posted to you in Slack'),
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
export type SlackLink = z.infer<typeof SlackLink>;
export type SlackLinkList = z.infer<typeof SlackLinkList>;
export type SlackLinkPreview = z.infer<typeof SlackLinkPreview>;
export type SlackLinkParams = z.infer<typeof SlackLinkParams>;
