import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Integration, IntegrationList, IntegrationMark } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const ENV = { RELAY_PROFILE: 'production', RELAY_OPENAPI_IMPORT: 'true' };
const PETS_JSON = readFileSync(
  new URL(
    '../../../../../packages/openapi-import/test/unit/fixtures/pets-3.0.json',
    import.meta.url,
  ),
  'utf8',
);
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const LIGHT =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><title>Pets</title>' +
  '<circle cx="12" cy="12" r="10" style="fill:#123456"/></svg>';
const LIGHT_STORED =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
  '<circle cx="12" cy="12" r="10" fill="#123456"/></svg>';
const DARK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#fff"/></svg>';

function putMark(h: ApiHarness, name: string, body: unknown, headers = JSON_AUTH) {
  return h.app.inject({
    method: 'PUT',
    url: `/integrations/${name}/mark`,
    headers,
    payload: JSON.stringify(body),
  });
}

const file = (h: ApiHarness, name: string, theme: 'light' | 'dark', v?: string) =>
  h.app.inject({
    method: 'GET',
    url: `/integrations/${name}/mark/${theme}.svg${v === undefined ? '' : `?v=${v}`}`,
    headers: AUTH,
  });

async function markAudit(h: ApiHarness) {
  const res = await h.tdb.pool.query<{ action: string; target_id: string; summary: object }>(
    `SELECT action, target_id, summary FROM audit_events
      WHERE action LIKE 'integration_mark_%' ORDER BY id`,
  );
  return res.rows;
}

describe('/integrations/{name}/mark (production profile, RELAY_OPENAPI_IMPORT on)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: ENV });
    const res = await h.app.inject({
      method: 'PUT',
      url: '/integrations/Pets',
      headers: JSON_AUTH,
      payload: JSON.stringify({ spec: PETS_JSON }),
    });
    expect(res.statusCode, res.body).toBe(201);
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-511: an uploaded mark is stored as sanitised, carried by list and get, and audited without the file', async () => {
    const res = await putMark(h, 'Pets', { light: LIGHT });
    expect(res.statusCode, res.body).toBe(200);
    const mark = IntegrationMark.parse(JSON.parse(res.body));
    expect(mark.has_dark).toBe(false);

    const list = IntegrationList.parse(
      JSON.parse((await h.app.inject({ method: 'GET', url: '/integrations', headers: AUTH })).body),
    );
    expect(list.integrations.find((i) => i.name === 'Pets')?.mark).toEqual(mark);
    const detail = Integration.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: '/integrations/Pets', headers: AUTH })).body,
      ),
    );
    expect(detail.mark).toEqual(mark);

    const audit = await markAudit(h);
    expect(audit).toEqual([
      {
        action: 'integration_mark_set',
        target_id: 'Pets',
        summary: {
          sha256: mark.sha256,
          has_dark: false,
          light_bytes: Buffer.byteLength(LIGHT_STORED),
          dark_bytes: null,
        },
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain('circle');
  });

  it('REQ-511: the file is served as image/svg+xml under a sandbox CSP, cached for good only when v names its hash', async () => {
    const detail = Integration.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: '/integrations/Pets', headers: AUTH })).body,
      ),
    );
    const sha = detail.mark?.sha256 ?? '';
    const pinned = await file(h, 'Pets', 'light', sha);
    expect(pinned.statusCode, pinned.body).toBe(200);
    expect(pinned.body).toBe(LIGHT_STORED);
    expect(pinned.headers['content-type']).toBe('image/svg+xml; charset=utf-8');
    expect(pinned.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(pinned.headers['x-content-type-options']).toBe('nosniff');
    expect(pinned.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    const stale = await file(h, 'Pets', 'light', 'f'.repeat(64));
    expect(stale.headers['cache-control']).toBe('private, no-cache');
    // Only a light file was sent, so it serves dark themes too.
    const dark = await file(h, 'Pets', 'dark');
    expect(dark.statusCode).toBe(200);
    expect(dark.body).toBe(LIGHT_STORED);
  });

  it('REQ-511: a dark file replaces the mark whole; the same upload twice keeps its hash', async () => {
    const first = IntegrationMark.parse(
      JSON.parse((await putMark(h, 'Pets', { light: LIGHT, dark: DARK })).body),
    );
    expect(first.has_dark).toBe(true);
    const again = IntegrationMark.parse(
      JSON.parse((await putMark(h, 'Pets', { light: LIGHT, dark: DARK })).body),
    );
    expect(again).toEqual(first);
    expect((await file(h, 'Pets', 'dark')).body).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#fff"/></svg>',
    );
    const lightOnly = IntegrationMark.parse(
      JSON.parse((await putMark(h, 'Pets', { light: LIGHT, dark: null })).body),
    );
    expect(lightOnly.has_dark).toBe(false);
    expect(lightOnly.sha256).not.toBe(first.sha256);
    expect((await file(h, 'Pets', 'dark')).body).toBe(LIGHT_STORED);
  });

  it('REQ-511: a file the allowlist refuses answers 422 invalid_mark naming the field, and the stored mark stays', async () => {
    const before = (await file(h, 'Pets', 'light')).body;
    const cases: [body: unknown, path: string][] = [
      [{ light: '<svg viewBox="0 0 1 1"><script>alert(1)</script></svg>' }, 'light'],
      [{ light: LIGHT, dark: '<svg viewBox="0 0 1 1" onload="alert(1)"><g/></svg>' }, 'dark'],
      [
        { light: '<svg viewBox="0 0 1 1"><image href="https://example.com/x.png"/></svg>' },
        'light',
      ],
      // Over 32 KiB as sent, in characters and in UTF-8.
      [{ light: `<svg viewBox="0 0 1 1"><g id="${'x'.repeat(33_000)}"/></svg>` }, 'light'],
      [
        { light: LIGHT, dark: `<svg viewBox="0 0 1 1"><g id="${'é'.repeat(17_000)}"/></svg>` },
        'dark',
      ],
    ];
    const got = [];
    for (const [body] of cases) {
      const res = await putMark(h, 'Pets', body);
      const error = errorOf(res.body);
      got.push([res.statusCode, error.code, error.details?.[0]?.path]);
    }
    expect(got).toEqual(cases.map(([, path]) => [422, 'invalid_mark', path]));
    expect((await file(h, 'Pets', 'light')).body).toBe(before);
  });

  it('REQ-511: a body the contract refuses is 400, and an unknown integration is 404 for every mark route', async () => {
    const extra = await putMark(h, 'Pets', { light: LIGHT, logo: 'x' });
    expect(extra.statusCode).toBe(400);
    const empty = await putMark(h, 'Pets', { light: '' });
    expect(empty.statusCode).toBe(400);
    const missing = [
      (await putMark(h, 'Nope', { light: LIGHT })).statusCode,
      (await file(h, 'Nope', 'light')).statusCode,
      (await h.app.inject({ method: 'DELETE', url: '/integrations/Nope/mark', headers: AUTH }))
        .statusCode,
    ];
    expect(missing).toEqual([404, 404, 404]);
  });

  it('REQ-511: a key with workflows:read sees the files but cannot upload or remove a mark', async () => {
    const minted = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: 'key_int00511',
      name: 'mark reader',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['workflows:read'],
      createdByUserId: null,
      expiresAt: null,
    });
    const headers = { authorization: `Bearer ${minted.key}`, 'content-type': 'application/json' };
    const read = await h.app.inject({
      method: 'GET',
      url: '/integrations/Pets/mark/light.svg',
      headers,
    });
    expect(read.statusCode).toBe(200);
    const write = await putMark(h, 'Pets', { light: LIGHT }, headers);
    const remove = await h.app.inject({
      method: 'DELETE',
      url: '/integrations/Pets/mark',
      headers,
    });
    expect([write.statusCode, remove.statusCode]).toEqual([403, 403]);
  });

  it('REQ-511: removing the mark answers 204 and audits it; the files and the summary field are gone', async () => {
    const res = await h.app.inject({
      method: 'DELETE',
      url: '/integrations/Pets/mark',
      headers: AUTH,
    });
    expect(res.statusCode, res.body).toBe(204);
    expect((await file(h, 'Pets', 'light')).statusCode).toBe(404);
    const detail = Integration.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: '/integrations/Pets', headers: AUTH })).body,
      ),
    );
    expect(detail.mark).toBeUndefined();
    const again = await h.app.inject({
      method: 'DELETE',
      url: '/integrations/Pets/mark',
      headers: AUTH,
    });
    expect(again.statusCode).toBe(404);
    expect((await markAudit(h)).at(-1)).toMatchObject({
      action: 'integration_mark_removed',
      target_id: 'Pets',
    });
  });
});

describe('/integrations/{name}/mark without RELAY_OPENAPI_IMPORT', () => {
  it('REQ-511: the mark routes are absent unless RELAY_OPENAPI_IMPORT is on', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    try {
      const calls = [
        { method: 'GET' as const, url: '/integrations/Pets/mark/light.svg' },
        { method: 'GET' as const, url: '/integrations/Pets/mark/dark.svg' },
        { method: 'DELETE' as const, url: '/integrations/Pets/mark' },
      ];
      const got = [];
      for (const c of calls) {
        const res = await h.app.inject({ ...c, headers: AUTH });
        got.push([res.statusCode, errorOf(res.body).message]);
      }
      // The router's own 404, not the service's "not found" for a missing integration.
      expect(got).toEqual(calls.map((c) => [404, `No route for ${c.method} ${c.url}`]));
    } finally {
      await h.close();
    }
  });
});
