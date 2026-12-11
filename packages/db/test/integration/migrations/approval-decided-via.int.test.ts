import { readdir } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { migrate } from '@relay/db';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';

// Each pair widens the approvals checks NOT VALID while its ACCESS EXCLUSIVE lock is held, and
// the next migration validates them under SHARE UPDATE EXCLUSIVE (Slack REQ-461, Teams REQ-462).
const NAMES = ['approvals_decided_via_check', 'approvals_decision_identity_check'];
const CHECKS = `SELECT conname, convalidated FROM pg_constraint
  WHERE conrelid = 'approvals'::regclass AND conname = ANY('{${NAMES.join(',')}}')
  ORDER BY conname`;

async function validatedAcross(widen: string, validate: string): Promise<void> {
  const old = await createTestDatabase({ empty: true });
  try {
    const files = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
    expect(files[files.indexOf(widen) + 1]).toBe(validate);
    await migrate({ databaseUrl: old.url, count: files.indexOf(widen) + 1 });
    expect((await old.pool.query(CHECKS)).rows).toEqual(
      NAMES.map((conname) => ({ conname, convalidated: false })),
    );
    expect(await migrate({ databaseUrl: old.url, count: 1 })).toEqual([
      validate.replace(/\.sql$/, ''),
    ]);
    expect((await old.pool.query(CHECKS)).rows).toEqual(
      NAMES.map((conname) => ({ conname, convalidated: true })),
    );
  } finally {
    await old.drop();
  }
}

it("REQ-461: Slack's decided_via and identity checks are NOT VALID after 0062 and validated by 0063", async () => {
  await validatedAcross('0062_slack_approvals.sql', '0063_validate_slack_approvals.sql');
});

it("REQ-462: Teams' decided_via and identity checks are NOT VALID after 0077 and validated by 0078", async () => {
  await validatedAcross('0077_teams_account_links.sql', '0078_validate_teams_account_links.sql');
});
