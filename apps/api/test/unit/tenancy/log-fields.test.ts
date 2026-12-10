import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLogger } from '../../../src/observability/logger.js';
import {
  runAsTenant,
  setRequestTenant,
  setTenancyMode,
  withTenantSlot,
} from '../../../src/tenancy/request-tenant.js';

afterEach(() => {
  setTenancyMode('single');
});

function capture() {
  const raw: string[] = [];
  const logger = createLogger(
    { level: 'info' },
    { write: (chunk: string) => void raw.push(chunk) },
  );
  const lines = () => raw.map((l) => z.record(z.string(), z.unknown()).parse(JSON.parse(l)));
  return { logger, lines };
}

describe('tenant on log lines (REQ-717)', () => {
  it('REQ-717: multi mode names the workspace on every line of a request or task, once', () => {
    setTenancyMode('multi');
    const { logger, lines } = capture();
    withTenantSlot(() => {
      logger.info('before auth');
      setRequestTenant({ workspaceId: 'ws_b' });
      logger.info('after auth');
      logger.child({ workspace_id: 'ws_bound' }).info('bound');
    });
    runAsTenant({ workspaceId: 'ws_c' }, () => {
      logger.info({ workspace_id: 'ws_given' }, 'given');
      logger.info('task');
    });
    const out = lines();
    expect(out.map((l) => l['workspace_id'])).toEqual([
      undefined,
      'ws_b',
      'ws_bound',
      'ws_given',
      'ws_c',
    ]);
  });

  it('REQ-717: single mode lines are unchanged', () => {
    const { logger, lines } = capture();
    runAsTenant({ workspaceId: 'ws_default' }, () => {
      logger.info('single');
    });
    expect(lines()[0]).not.toHaveProperty('workspace_id');
  });
});
