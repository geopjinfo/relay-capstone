import { describe, it } from 'vitest';
import { tenantLeakChecks } from './tenant-leak-suite.js';

// The worker half (REQ-761 part two): the worker role holds to its job's workspace with no
// exception. The claim runs as every workspace ('*', REQ-714), which a scoped transaction
// never is. This is the acceptance test for the worker's workspace policies.
const checks = tenantLeakChecks({
  role: 'relay_worker',
  // The worker never updates secrets; steps it updates on every checkpoint.
  canary: 'steps',
  // The worker writes a workspace key on few tables: it moves nothing between tenants by design.
  minMovable: 2,
  hiddenFromScoped: [
    {
      table: 'org_claim_marks',
      reason: 'Only the fair claim, which runs across workspaces, reads or stamps the marks.',
    },
    {
      table: 'org_plans',
      reason: "Only the fair claim, which runs across workspaces, reads a plan's running cap.",
    },
  ],
});

describe('database leak suite, worker role', { shuffle: false }, () => {
  it(
    'REQ-761: the catalog lists the tenant tables and the fixture gave B rows to probe',
    checks.catalog,
  );
  it(
    "REQ-761: with A's workspace set, every readable tenant table returns only A's rows",
    checks.scopedRead,
  );
  it(
    "REQ-761: an insert carrying B's workspace or org is refused by the table's RLS policy",
    checks.insertRefused,
  );
  it(
    'REQ-761: from an empty workspace, writes that read no column reach no row',
    checks.blindWrites,
  );
  it(
    "REQ-761: with A's workspace set, a delete aimed at B touches nothing and an update can't move A's rows into B",
    checks.deleteAndMove,
  );
  it(
    'REQ-761: the blind-write probe catches a table whose policy covers reads but not writes',
    checks.blindWriteCanary,
  );
});
