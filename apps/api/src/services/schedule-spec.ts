import type { ScheduleSpec } from '@relay/db';
import type { WorkflowDefinition } from '@relay/engine';

/**
 * A validated schedule trigger as the row stores it (REQ-233), defaults filled: UTC, `skip`
 * overlapping fires, catch up `once`. Publish validation has already refused anything else.
 */
export function scheduleSpec(
  trigger: WorkflowDefinition['trigger'] & { cron: string },
): ScheduleSpec {
  return {
    cron: trigger.cron.trim(),
    timezone: trigger.timezone ?? 'UTC',
    overlap: trigger.overlap === 'allow' ? 'allow' : 'skip',
    catchUp: trigger.catch_up === 'none' ? 'none' : 'once',
  };
}
