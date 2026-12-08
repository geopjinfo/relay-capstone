import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dockerOverSocket } from '../../src/docker.js';

const ID = 'a'.repeat(64);
let dir: string | undefined;
let server: Server | undefined;
afterEach(() => {
  server?.close();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
});

/** A fake Docker Engine on a Unix socket that records each request line. */
async function fakeDocker(answer: (method: string, url: string) => [number, unknown]) {
  dir = mkdtempSync(join(tmpdir(), 'chaos-docker-'));
  const socketPath = join(dir, 'docker.sock');
  const seen: string[] = [];
  server = createServer((req, res) => {
    seen.push(`${req.method ?? ''} ${req.url ?? ''}`);
    const [status, body] = answer(req.method ?? '', req.url ?? '');
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  });
  await new Promise<void>((r) => server?.listen(socketPath, r));
  return { docker: dockerOverSocket(socketPath, 1_000), seen };
}

describe('REQ-491: Docker over its socket', () => {
  it('REQ-491: lists running containers by label and checks the label again itself', async () => {
    const { docker, seen } = await fakeDocker(() => [
      200,
      [
        { Id: ID, Names: ['/relay-worker-1'], Labels: { 'relay.chaos': 'allowed' } },
        // A Docker that ignored the filter must not hand the gate Postgres.
        { Id: 'b'.repeat(64), Names: ['/relay-postgres-1'], Labels: {} },
        { Id: 'c'.repeat(64), Names: ['/x'], Labels: { 'relay.chaos': 'denied' } },
      ],
    ]);
    expect(await docker.listLabelled('relay.chaos=allowed')).toEqual([
      { id: ID, name: 'relay-worker-1' },
    ]);
    const [line] = seen;
    const url = new URL(line?.split(' ')[1] ?? '', 'http://docker');
    expect(url.pathname).toBe('/containers/json');
    expect(JSON.parse(url.searchParams.get('filters') ?? '')).toEqual({
      label: ['relay.chaos=allowed'],
      status: ['running'],
    });
  });

  it('REQ-491: sends SIGKILL to a full container id only', async () => {
    const { docker, seen } = await fakeDocker(() => [204, undefined]);
    await docker.kill(ID);
    expect(seen).toEqual([`POST /containers/${ID}/kill?signal=SIGKILL`]);
    await expect(docker.kill('abc123def456')).rejects.toThrow('not a container id');
    await expect(docker.kill(`${ID.slice(1)}/`)).rejects.toThrow('not a container id');
    expect(seen).toHaveLength(1);
  });

  it('REQ-490: starts a full container id only, and takes already-started as done', async () => {
    const { docker, seen } = await fakeDocker(() => [204, undefined]);
    await docker.start(ID);
    expect(seen).toEqual([`POST /containers/${ID}/start`]);
    await expect(docker.start('abc123def456')).rejects.toThrow('not a container id');
    server?.close();
    const again = await fakeDocker(() => [304, undefined]);
    await expect(again.docker.start(ID)).resolves.toBeUndefined();
    server?.close();
    const broken = await fakeDocker(() => [500, {}]);
    await expect(broken.docker.start(ID)).rejects.toMatchObject({ status: 502 });
  });

  it('REQ-491: a container gone or stopped before the kill is reported as not found', async () => {
    for (const status of [404, 409]) {
      const { docker } = await fakeDocker(() => [status, {}]);
      await expect(docker.kill(ID)).rejects.toMatchObject({ status: 404 });
      server?.close();
    }
  });

  it('REQ-491: an answer other than 204 or 200 is an error', async () => {
    const { docker } = await fakeDocker(() => [500, {}]);
    await expect(docker.kill(ID)).rejects.toMatchObject({ status: 502 });
    await expect(docker.listLabelled('relay.chaos=allowed')).rejects.toThrow(
      'docker list answered 500',
    );
  });

  it('REQ-491: lists by every label asked for and checks each again, so another project is left out', async () => {
    const project = 'com.docker.compose.project=relay-demo';
    const { docker, seen } = await fakeDocker(() => [
      200,
      [
        {
          Id: ID,
          Names: ['/relay-demo-worker-1'],
          Labels: { 'relay.chaos': 'allowed', 'com.docker.compose.project': 'relay-demo' },
        },
        // A second stack's worker that a Docker ignoring the filter would hand back.
        {
          Id: 'b'.repeat(64),
          Names: ['/other-worker-1'],
          Labels: { 'relay.chaos': 'allowed', 'com.docker.compose.project': 'other' },
        },
      ],
    ]);
    expect(await docker.listLabelled(['relay.chaos=allowed', project])).toEqual([
      { id: ID, name: 'relay-demo-worker-1' },
    ]);
    const url = new URL(seen[0]?.split(' ')[1] ?? '', 'http://docker');
    expect(JSON.parse(url.searchParams.get('filters') ?? '')).toEqual({
      label: ['relay.chaos=allowed', project],
      status: ['running'],
    });
    // A bare key or no label at all would widen the list, so neither reaches Docker.
    await expect(docker.listLabelled(['relay.chaos'])).rejects.toMatchObject({ status: 400 });
    await expect(docker.listLabelled([])).rejects.toMatchObject({ status: 400 });
    expect(seen).toHaveLength(1);
  });
});
