import { describeTenantLeakSuite } from './tenant-leak-suite.js';

// The worker half (REQ-761 part two): the worker role holds to its job's workspace everywhere
// but the claim, which finds due jobs in every workspace before it knows which one it took
// (REQ-714). This is the acceptance test for the worker's workspace policies.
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
  exceptions: [
    {
      table: 'jobs',
      commands: ['select', 'update'],
      reason:
        'The claim reads due jobs across workspaces and leases one before its workspace is known; the lease sets it from then on.',
    },
  ],
});
