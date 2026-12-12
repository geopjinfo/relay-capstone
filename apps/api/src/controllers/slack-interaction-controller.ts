import type { AuthTrail } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type {
  SlackClick,
  SlackInteractionService,
  SlackReply,
} from '../services/slack-interaction-service.js';

export type { SlackClick, SlackReply };

export interface SlackInteractionController {
  press(click: SlackClick, log: Logger, trail: AuthTrail): Promise<SlackReply>;
}

/** Thin on purpose: a press always answers Slack with a reply, never an HTTP error. */
export function createSlackInteractionController(
  service: SlackInteractionService,
): SlackInteractionController {
  return { press: (click, log, trail) => service.press(click, log, trail) };
}
