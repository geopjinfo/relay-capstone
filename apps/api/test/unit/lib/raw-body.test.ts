import { describe, expect, it } from 'vitest';
import { isInboundEmailUrl } from '../../../src/lib/raw-body.js';

describe('inbound email URLs (REQ-468)', () => {
  it('REQ-468: only /hooks/{id}/email/{provider} skips the raw copy and the NUL refusal', () => {
    for (const url of [
      '/hooks/wf_1/email/postmark',
      '/hooks/wf_1/email/postmark?x=1',
      '/hooks/wf%2F1/email/postmark',
    ])
      expect(isInboundEmailUrl(url), url).toBe(true);
    for (const url of [
      '/hooks/wf_1',
      '/hooks/wf_1?email/postmark',
      '/hooks/wf_1/email',
      '/hooks/wf_1/email/postmark/extra',
      '/hooks//email/postmark',
      '/workflows/wf_1/email/postmark',
    ])
      expect(isInboundEmailUrl(url), url).toBe(false);
  });
});
