import { describe, expect, it } from 'vitest';
import {
  createSecurityEvents,
  SAMPLED_LINES_PER_MINUTE,
  type SecurityEvent,
} from '../../../src/observability/security-events.js';

describe('security events', () => {
  it('REQ-276: flood-rate events count every time but log at most a few lines a minute per reason', () => {
    let t = 0;
    const counted: SecurityEvent[] = [];
    const sink = createSecurityEvents({ securityEvent: (e) => counted.push(e) }, () => t);
    const lines: object[] = [];
    const req = { ip: '203.0.113.9', log: { warn: (o: object) => lines.push(o) } };
    for (let i = 0; i < 50; i++) sink.record(req, 'rate_limited', { reason: 'hook_ip' });
    sink.record(req, 'rate_limited', { reason: 'api_key' });
    for (let i = 0; i < 20; i++) sink.record(req, 'login_failed', { reason: 'bad_password' });
    expect(counted).toHaveLength(71);
    expect(lines).toHaveLength(SAMPLED_LINES_PER_MINUTE + 1 + 20);
    // The next minute starts a new allowance.
    t = 60_000;
    sink.record(req, 'rate_limited', { reason: 'hook_ip' });
    expect(lines).toHaveLength(SAMPLED_LINES_PER_MINUTE + 22);
  });
});
