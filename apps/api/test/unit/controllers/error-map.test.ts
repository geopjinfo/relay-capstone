import { describe, expect, it } from 'vitest';
import { API_ERROR_CODES, PUBLISH_ERROR_CODES } from '@relay/contract';
import { ERROR_DESCRIPTIONS, ERROR_STATUS } from '../../../src/controllers/error-map.js';
import { toErrorResult } from '../../../src/controllers/http-result.js';

describe('error map', () => {
  it('REQ-024: every contract code has a status and a description', () => {
    for (const code of API_ERROR_CODES) {
      expect(ERROR_STATUS[code]).toBeGreaterThanOrEqual(400);
      expect(ERROR_STATUS[code]).toBeLessThan(600);
      expect(ERROR_DESCRIPTIONS[code].length).toBeGreaterThan(0);
    }
    expect(Object.keys(ERROR_STATUS).sort()).toEqual([...API_ERROR_CODES].sort());
  });

  it('REQ-024: follows the AC §7 status table', () => {
    expect(ERROR_STATUS.unauthorized).toBe(401);
    expect([401, 403]).toContain(ERROR_STATUS.webhook_secret_missing);
    expect([401, 403]).toContain(ERROR_STATUS.webhook_secret_invalid);
    expect(ERROR_STATUS.not_found).toBe(404);
    for (const code of PUBLISH_ERROR_CODES) expect(ERROR_STATUS[code]).toBe(422);
    expect(ERROR_STATUS.workflow_not_published).toBe(409);
    expect(ERROR_STATUS.approval_already_decided).toBe(409);
    expect(ERROR_STATUS.run_already_terminal).toBe(409);
  });

  it('REQ-074: database_busy carries Retry-After', () => {
    expect(toErrorResult({ code: 'database_busy', message: 'x' })).toEqual({
      status: 503,
      body: { error: { code: 'database_busy', message: 'x' } },
      headers: { 'retry-after': '1' },
    });
  });
});
