import { describeTenantLeakSuite } from './tenant-leak-suite.js';

// The worker half (REQ-761 part two): the worker role holds to its job's workspace with no
// exception. The claim runs as every workspace ('*', REQ-714), which a scoped transaction
// never is. This is the acceptance test for the worker's workspace policies.
describeTenantLeakSuite({
  role: 'relay_worker',
  title: 'database leak suite, worker role',
  // The worker never updates secrets; steps it updates on every checkpoint.
  canary: 'steps',
  // The worker writes a workspace key on few tables: it moves nothing between tenants by design.
  minMovable: 2,
  hiddenFromScoped: [
    {
      table: 'org_claim_marks',
      reason: 'Only the fair claim, which runs across workspaces, reads or stamps the marks.',
    },
  ],
});
