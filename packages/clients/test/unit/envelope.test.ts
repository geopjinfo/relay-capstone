import { describe, expect, it } from 'vitest';
import { SecretIntegrityError, SecretsUnavailableError } from '@relay/engine';
import {
  createLocalKeyWrapper,
  createLocalSecretCipher,
  createSecretCipher,
  dataKeyAad,
  decodeKek,
  KeyUnavailableError,
  kekId,
  loadLocalKeks,
  newDataKey,
  open,
  seal,
  SealOpenError,
  secretAad,
  loadOrgKeks,
} from '../../src/index.js';

const KEK = Buffer.alloc(32, 7);
const OLD_KEK = Buffer.alloc(32, 9);

describe('envelope encryption', () => {
  it('REQ-223: a sealed value opens with the same key and additional data', () => {
    const key = newDataKey();
    const sealed = seal(key, Buffer.from('s3cret'), secretAad('ws_a', 'TOKEN', 1));
    expect(sealed.includes(Buffer.from('s3cret'))).toBe(false);
    expect(open(key, sealed, secretAad('ws_a', 'TOKEN', 1)).toString()).toBe('s3cret');
  });

  it('REQ-223: two seals of one value differ, since each has a fresh nonce', () => {
    const key = newDataKey();
    const aad = secretAad('ws_a', 'TOKEN', 1);
    expect(seal(key, Buffer.from('x'), aad).equals(seal(key, Buffer.from('x'), aad))).toBe(false);
  });

  it.each([
    ['another workspace', secretAad('ws_b', 'TOKEN', 1)],
    ['another name', secretAad('ws_a', 'OTHER', 1)],
    ['another version', secretAad('ws_a', 'TOKEN', 2)],
  ])('REQ-223: a ciphertext moved to %s does not open', (_label, aad) => {
    const key = newDataKey();
    const sealed = seal(key, Buffer.from('v'), secretAad('ws_a', 'TOKEN', 1));
    expect(() => open(key, sealed, aad)).toThrow(SealOpenError);
  });

  it('REQ-223: a changed byte, a wrong key or an unknown format does not open', () => {
    const key = newDataKey();
    const aad = secretAad('ws_a', 'TOKEN', 1);
    const sealed = seal(key, Buffer.from('value'), aad);
    const flipped = Buffer.from(sealed);
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
    expect(() => open(key, flipped, aad)).toThrow(SealOpenError);
    expect(() => open(newDataKey(), sealed, aad)).toThrow(SealOpenError);
    const v2 = Buffer.from(sealed);
    v2[0] = 2;
    expect(() => open(key, v2, aad)).toThrow(SealOpenError);
    expect(() => open(key, Buffer.alloc(5), aad)).toThrow(SealOpenError);
  });

  it('REQ-223: keys must be 32 bytes', () => {
    expect(() => seal(Buffer.alloc(16), Buffer.from('x'), 'a')).toThrow(RangeError);
    expect(() => createLocalKeyWrapper(Buffer.alloc(31))).toThrow(RangeError);
  });
});

describe('local key wrapper', () => {
  it('REQ-223: wraps under the current KEK and unwraps by its id', async () => {
    const w = createLocalKeyWrapper(KEK);
    expect(w.currentKekId).toBe(kekId(KEK));
    expect(w.currentKekId).toMatch(/^[0-9a-f]{16}$/);
    const dek = newDataKey();
    const wrapped = await w.wrap(dek, dataKeyAad('ws_a'));
    expect((await w.unwrap(wrapped, w.currentKekId, dataKeyAad('ws_a'))).equals(dek)).toBe(true);
    await expect(w.unwrap(wrapped, w.currentKekId, dataKeyAad('ws_b'))).rejects.toThrow(
      SealOpenError,
    );
  });

  it('REQ-223: a key wrapped under a previous KEK still unwraps while that KEK is configured', async () => {
    const before = createLocalKeyWrapper(OLD_KEK);
    const dek = newDataKey();
    const wrapped = await before.wrap(dek, dataKeyAad('ws_a'));
    const rotated = createLocalKeyWrapper(KEK, [OLD_KEK]);
    expect(rotated.currentKekId).not.toBe(before.currentKekId);
    const back = await rotated.unwrap(wrapped, before.currentKekId, dataKeyAad('ws_a'));
    expect(back.equals(dek)).toBe(true);
    await expect(
      createLocalKeyWrapper(KEK).unwrap(wrapped, before.currentKekId, dataKeyAad('ws_a')),
    ).rejects.toThrow(KeyUnavailableError);
  });
});

describe('KEK config', () => {
  const b64 = KEK.toString('base64');
  const hex = OLD_KEK.toString('hex');

  it('REQ-223: takes base64 or hex, from the variable or a file, plus previous keys', () => {
    expect(decodeKek(b64)?.equals(KEK)).toBe(true);
    expect(decodeKek(` ${hex}\n`)?.equals(OLD_KEK)).toBe(true);
    const fromFile = loadLocalKeks(
      { kekFile: '/run/secrets/kek', previous: hex },
      () => `${b64}\n`,
    );
    expect(fromFile.ok && fromFile.keks.current.equals(KEK)).toBe(true);
    expect(fromFile.ok && fromFile.keks.previous.length).toBe(1);
  });

  it.each([
    ['nothing set', {}, 'RELAY_SECRETS_KEK'],
    ['both set', { kek: b64, kekFile: '/k' }, 'RELAY_SECRETS_KEK'],
    ['a short key', { kek: Buffer.alloc(16).toString('base64') }, 'RELAY_SECRETS_KEK'],
    ['a passphrase', { kek: 'correct horse battery staple' }, 'RELAY_SECRETS_KEK'],
    ['a bad previous key', { kek: b64, previous: `${hex},nope` }, 'RELAY_SECRETS_KEK_PREVIOUS'],
  ])('REQ-223: %s is a config issue naming the variable', (_label, src, path) => {
    const res = loadLocalKeks(src, () => '');
    expect(res.ok).toBe(false);
    expect(!res.ok && res.issues.map((i) => i.path)).toContain(path);
  });

  it('REQ-223: an unreadable file names the file variable, not its contents', () => {
    const res = loadLocalKeks({ kekFile: '/nope' }, () => {
      throw Object.assign(new Error('ENOENT: /nope'), { code: 'ENOENT' });
    });
    expect(!res.ok && res.issues).toEqual([
      { path: 'RELAY_SECRETS_KEK_FILE', message: "can't be read (ENOENT)" },
    ]);
  });
});

describe('secret cipher', () => {
  const ws = 'ws_default';
  const ref = { workspaceId: ws, name: 'API_TOKEN', version: 1 };

  it('REQ-223: an unknown KEK is retryable, a changed byte is an integrity failure', async () => {
    const cipher = createLocalSecretCipher(KEK);
    const made = await cipher.newKey(ws);
    const other = createLocalSecretCipher(OLD_KEK);
    await expect(other.unwrap(ws, made.wrapped)).rejects.toBeInstanceOf(SecretsUnavailableError);
    const flipped = Buffer.from(made.wrapped.wrappedKey);
    flipped[flipped.length - 1] = (flipped.at(-1) ?? 0) ^ 1;
    await expect(
      cipher.unwrap(ws, { ...made.wrapped, wrappedKey: flipped }),
    ).rejects.toBeInstanceOf(SecretIntegrityError);
    const sealed = cipher.seal(made.dataKey, ref, 'v');
    expect(cipher.open(made.dataKey, ref, sealed)).toBe('v');
    // Moved to another version: the additional data no longer matches.
    expect(() => cipher.open(made.dataKey, { ...ref, version: 2 }, sealed)).toThrow(
      SecretIntegrityError,
    );
  });

  it('REQ-223: a key service outage while wrapping is retryable, and the new data key is zeroed', async () => {
    const down = new KeyUnavailableError('key service down');
    const seen: Buffer[] = [];
    const cipher = createSecretCipher({
      currentKekId: 'aaaaaaaaaaaaaaaa',
      wrap: (dataKey) => {
        seen.push(dataKey);
        return Promise.reject(down);
      },
      unwrap: () => Promise.reject(down),
    });
    await expect(cipher.newKey(ws)).rejects.toBeInstanceOf(SecretsUnavailableError);
    expect(seen.map((k) => k.equals(Buffer.alloc(32)))).toEqual([true]);
    await expect(cipher.rewrap(ws, newDataKey())).rejects.toBeInstanceOf(SecretsUnavailableError);
  });
});

describe('per-org KEKs', () => {
  const b64 = (n: number) => Buffer.alloc(32, n).toString('base64');
  const file = (json: unknown) => () => JSON.stringify(json);

  it('REQ-763: the org KEK file is optional, and each org gets its current and previous KEKs', () => {
    expect(loadOrgKeks(undefined)).toEqual({ ok: true, orgKeks: new Map() });
    const res = loadOrgKeks('orgs.json', file({ org_a: { current: b64(1), previous: [b64(2)] } }));
    expect(res.ok && res.orgKeks.get('org_a')?.previous).toHaveLength(1);
  });

  it('REQ-763: a bad entry names the org and never shows a key', () => {
    const res = loadOrgKeks(
      'orgs.json',
      file({
        nope: { current: b64(1) },
        org_b: { current: 'short' },
        org_c: { current: b64(3) },
        org_d: { current: b64(3) },
      }),
    );
    expect(res.ok).toBe(false);
    const text = JSON.stringify(res);
    expect(text).toContain('entry 1 is not keyed by an org id');
    expect(text).not.toContain('nope');
    expect(text).toContain('org_b current');
    expect(text).toContain('lists a KEK twice or shares one with another org');
    expect(text).not.toContain(b64(3));
    expect(loadOrgKeks('orgs.json', () => '{').ok).toBe(false);
  });

  it("REQ-763: an org's keys wrap under its own KEK, open with any configured one, and only there", async () => {
    const orgs = new Map([['org_a', { current: Buffer.alloc(32, 7), previous: [] }]]);
    const cipher = createLocalSecretCipher(Buffer.alloc(32, 1), [], orgs);
    expect(cipher.kekIdFor?.('org_a')).toBe(kekId(Buffer.alloc(32, 7)));
    expect(cipher.kekIdFor?.('org_b')).toBe(cipher.currentKekId);
    const made = await cipher.newKey('ws_a', 'org_a');
    expect(made.wrapped.kekId).toBe(kekId(Buffer.alloc(32, 7)));
    expect((await cipher.unwrap('ws_a', made.wrapped)).equals(made.dataKey)).toBe(true);
    // The install cipher alone can't open it: the org's KEK is what its keys hang on.
    await expect(
      createLocalSecretCipher(Buffer.alloc(32, 1)).unwrap('ws_a', made.wrapped),
    ).rejects.toBeInstanceOf(SecretsUnavailableError);
    // Without org KEKs the cipher has no kekIdFor, so callers skip the org lookup.
    expect(createLocalSecretCipher(Buffer.alloc(32, 1)).kekIdFor).toBeUndefined();
  });
});
