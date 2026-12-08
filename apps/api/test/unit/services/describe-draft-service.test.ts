import { describe, expect, it } from 'vitest';
import { keepTriggerSettings } from '../../../src/services/describe-draft-service.js';

// REQ-562: the model picks the trigger type (and a schedule's cron); what the workflow set on the
// same type stays, so describing new steps never weakens how its trigger is checked.

describe('keepTriggerSettings (REQ-562)', () => {
  it('REQ-562: a signed webhook keeps its signing secret name, scheme and dedupe', () => {
    const stored = {
      type: 'webhook',
      secret: 'whsec_stored',
      signing_secret: 'github_hook',
      signature_scheme: 'github',
      dedupe: true,
    } as const;
    expect(keepTriggerSettings(stored, { type: 'webhook', secret: '[Redacted]' })).toEqual({
      trigger: { ...stored, secret: '[Redacted]' },
      dropped: [],
    });
  });

  it("REQ-562: a schedule keeps its timezone and overlap but takes the model's cron", () => {
    const stored = { type: 'schedule', cron: '0 9 * * *', timezone: 'Asia/Dubai', overlap: 'skip' };
    expect(keepTriggerSettings(stored, { type: 'schedule', cron: '0 8 * * 1' }).trigger).toEqual({
      ...stored,
      cron: '0 8 * * 1',
    });
  });

  it('REQ-562: a new trigger type keeps none of the old settings and names them', () => {
    const stored = { type: 'schedule', cron: '0 9 * * *', timezone: 'Asia/Dubai' };
    expect(keepTriggerSettings(stored, { type: 'webhook', secret: 'whsec_new' })).toEqual({
      trigger: { type: 'webhook', secret: 'whsec_new' },
      dropped: ['cron', 'timezone'],
    });
  });

  it('REQ-562: priority applies to every trigger type, so it survives a type change', () => {
    const stored = { type: 'manual', priority: 'high' };
    expect(keepTriggerSettings(stored, { type: 'webhook', secret: 'whsec_new' })).toEqual({
      trigger: { type: 'webhook', secret: 'whsec_new', priority: 'high' },
      dropped: [],
    });
  });
});
