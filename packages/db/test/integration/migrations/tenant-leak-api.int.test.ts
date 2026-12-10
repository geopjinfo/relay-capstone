import { describe, it } from 'vitest';
import { tenantLeakChecks } from './tenant-leak-suite.js';

// The api half (REQ-761 part one). The titles stay in this file so `vitest list` collects them.
const checks = tenantLeakChecks({ role: 'relay_api' });

describe('database leak suite, api role', { shuffle: false }, () => {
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
