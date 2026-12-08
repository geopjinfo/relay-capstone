import { flagOn, type RelayProfile, type ResolvedFlag } from '@relay/contract';
import type { IntakeHoldRepository } from '@relay/db';

/**
 * Startup check (REQ-385, D-1760 C4): with RELAY_INTAKE_HOLD off, a production api would accept
 * runs of a held workflow as ready and let the queue TTL cancel the parked ones, and nothing
 * could release them; a released run not yet started would be expired from its creation instead
 * of its release. So it refuses to start while any hold, held run or such released run exists.
 * The reason, or null to go on.
 */
export async function intakeHoldRefusal(
  profile: RelayProfile,
  flags: readonly ResolvedFlag[],
  holds: Pick<IntakeHoldRepository, 'anyExist'>,
): Promise<string | null> {
  if (profile !== 'production' || flagOn(flags, 'RELAY_INTAKE_HOLD')) return null;
  if (!(await holds.anyExist())) return null;
  return 'RELAY_INTAKE_HOLD is off but intake holds, held runs or released runs not yet started exist: turn the flag back on, release every hold and let the released runs start first (RUNBOOK "Intake hold")';
}
