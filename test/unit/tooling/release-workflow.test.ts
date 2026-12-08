import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// REQ-271, D-1705: release images are built, pushed, signed and attested only from a tag or a
// manual run, with the least token the job needs.

const repo = new URL('../../../', import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, repo), 'utf8');
const RELEASE = '.github/workflows/release.yml';
const wf: unknown = parse(text(RELEASE));

const field = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>(
    (v, k) => (typeof v === 'object' && v !== null ? Reflect.get(v, k) : undefined),
    value,
  );
const keysOf = (v: unknown): string[] =>
  typeof v === 'object' && v !== null ? Object.keys(v) : [];
const job = field(wf, 'jobs', 'images');
const steps = ((): unknown[] => {
  const s = field(job, 'steps');
  return Array.isArray(s) ? s : [];
})();
const step = (action: string): unknown =>
  steps.find((s) => String(field(s, 'uses')).startsWith(`${action}@`));

describe('release workflow (REQ-271)', () => {
  it('REQ-271: only a version tag or a manual run starts it, never a pull request, and only a tag pushes', () => {
    expect(keysOf(field(wf, 'on')).sort()).toEqual(['push', 'workflow_dispatch']);
    expect(field(wf, 'on', 'push')).toEqual({ tags: ['v*'] });
    expect(field(wf, 'on', 'workflow_dispatch')).toBeNull();
    expect(text(RELEASE)).not.toMatch(/pull_request/);
    expect(field(job, 'env', 'PUSH')).toBe(
      "${{ github.event_name == 'push' && github.ref_type == 'tag' }}",
    );
    expect(field(step('docker/build-push-action'), 'with', 'push')).toBe(
      "${{ env.PUSH == 'true' }}",
    );
  });

  it('REQ-271: a tag must be a SemVer version whose commit is on main before anything is pushed', () => {
    const guard = steps.find((s) => String(field(s, 'name')).startsWith('Release tag is'));
    expect(field(guard, 'if')).toBe("env.PUSH == 'true'");
    expect(String(field(guard, 'run'))).toContain(
      'git merge-base --is-ancestor "${GITHUB_SHA}" origin/main',
    );
    expect(steps.indexOf(guard)).toBeLessThan(steps.indexOf(step('docker/build-push-action')));
    expect(field(step('actions/checkout'), 'with')).toEqual({
      'persist-credentials': false,
      'fetch-depth': 0,
    });
  });

  it('REQ-271: the token can read the repository, write packages and mint an OIDC token, nothing more', () => {
    expect(field(wf, 'permissions')).toEqual({ contents: 'read' });
    expect(field(job, 'permissions')).toEqual({
      contents: 'read',
      packages: 'write',
      'id-token': 'write',
      attestations: 'write',
    });
  });

  it('REQ-271: every action is pinned by commit', () => {
    const used = [...text(RELEASE).matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((m) => m[1] ?? '');
    expect(used.length).toBeGreaterThan(0);
    for (const u of used) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });

  it('REQ-271: each image carries an SBOM and max-mode provenance, and its digest is signed and attested', () => {
    expect(field(job, 'strategy', 'matrix', 'app')).toEqual(['api', 'worker', 'prism-lite']);
    for (const name of ['api', 'worker', 'prism-lite'])
      expect(() => text(`apps/${name}/Dockerfile`)).not.toThrow();
    const build = step('docker/build-push-action');
    expect(field(build, 'with', 'file')).toBe('apps/${{ matrix.app }}/Dockerfile');
    expect(field(build, 'with', 'sbom')).toBe(true);
    expect(field(build, 'with', 'provenance')).toBe('mode=max');
    const sign = steps.find((s) => String(field(s, 'run')).startsWith('cosign sign'));
    // The digest, never a tag, so a moved tag can't borrow the signature.
    expect(String(field(sign, 'run'))).toBe('cosign sign --yes "${IMAGE}@${DIGEST}"');
    expect(field(sign, 'env', 'DIGEST')).toBe('${{ steps.build.outputs.digest }}');
    const attest = step('actions/attest-build-provenance');
    expect(field(attest, 'with', 'subject-digest')).toBe('${{ steps.build.outputs.digest }}');
    expect(field(attest, 'with', 'push-to-registry')).toBe(true);
  });

  it('REQ-271: login, signing and attesting run only when the images are pushed', () => {
    for (const s of [
      step('docker/login-action'),
      step('sigstore/cosign-installer'),
      step('actions/attest-build-provenance'),
      steps.find((x) => String(field(x, 'run')).startsWith('cosign sign')),
    ])
      expect(field(s, 'if')).toBe("env.PUSH == 'true'");
  });
});
