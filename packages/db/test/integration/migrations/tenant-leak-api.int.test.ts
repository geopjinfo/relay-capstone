import { describeTenantLeakSuite } from './tenant-leak-suite.js';

// The api half (REQ-761 part one): the api role has no cross-workspace exception at all.
describeTenantLeakSuite({ role: 'relay_api', title: 'database leak suite, api role' });
