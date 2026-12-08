import { describe, expect, it } from 'vitest';
import { gitFileUrl } from '../../../src/lib/git-file-url.js';

const SHA = 'c'.repeat(40);

describe('git file url', () => {
  it('REQ-504: links a file at its commit on GitHub and GitLab', () => {
    expect(gitFileUrl('https://github.com/acme/flows', SHA, 'relay/workflows/a.json')).toBe(
      `https://github.com/acme/flows/blob/${SHA}/relay/workflows/a.json`,
    );
    expect(gitFileUrl('https://github.com/acme/flows.git', SHA, 'a.json')).toBe(
      `https://github.com/acme/flows/blob/${SHA}/a.json`,
    );
    expect(gitFileUrl('https://github.com/acme/flows.git/', SHA, 'a.json')).toBe(
      `https://github.com/acme/flows/blob/${SHA}/a.json`,
    );
    expect(gitFileUrl('https://gitlab.com/acme/ops/flows/', SHA, 'relay/a b.json')).toBe(
      `https://gitlab.com/acme/ops/flows/-/blob/${SHA}/relay/a%20b.json`,
    );
  });

  it('REQ-504: gives no link for a host whose layout is unknown', () => {
    expect(gitFileUrl('https://git.example.com/acme/flows', SHA, 'a.json')).toBeNull();
    expect(gitFileUrl('https://', SHA, 'a.json')).toBeNull();
  });
});
