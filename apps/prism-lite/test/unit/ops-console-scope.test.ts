import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// D-1263: the ops console shares the admin token, so it must stay on the read routes.
const here = dirname(fileURLToPath(import.meta.url));
const script = readFileSync(join(here, '../../console/app.js'), 'utf8');

describe('ops console scope (REQ-424, D-1263)', () => {
  it('REQ-424: the ops console page never calls the capture or content routes', () => {
    expect(script).toContain('/admin/usage');
    expect(script).toContain('/admin/requests');
    expect(script).not.toMatch(/\/admin\/capture/);
    expect(script).not.toMatch(/\/content\b/);
    expect(script).not.toMatch(/\bmessages\b/);
  });
});
