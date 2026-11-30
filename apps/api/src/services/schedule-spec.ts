import type { ScheduleSpec } from '@relay/db';
import { canonicalTimeZone, type WorkflowDefinition } from '@relay/engine';

/**
 * A validated schedule trigger as the row stores it (REQ-233), defaults filled: UTC, `skip`
 * overlapping fires, catch up `once`. Publish validation has already refused anything else.
 */
export function scheduleSpec(
  trigger: WorkflowDefinition['trigger'] & { cron: string },
): ScheduleSpec {
  return {
    cron: trigger.cron.trim(),
    // Stored as the zone's canonical name, so `america/new_york` reads back as the IANA id.
    timezone: canonicalTimeZone(trigger.timezone ?? 'UTC'),
    overlap: trigger.overlap === 'allow' ? 'allow' : 'skip',
    catchUp: trigger.catch_up === 'none' ? 'none' : 'once',
  };
}
