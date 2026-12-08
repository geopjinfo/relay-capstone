import pg from 'pg';
import { beforeEach, expect, it, vi } from 'vitest';
import { createPrismPool, PRISM_POOL_MAX } from '../../src/database.js';

const { query, end } = vi.hoisted(() => ({
  query: vi.fn<
    () => Promise<{
      rows: {
        ready: boolean;
        migrations_ready: boolean;
        provider_grants_ready: boolean;
        external_grants_ready: boolean;
      }[];
    }>
  >(),
  end: vi.fn<() => Promise<void>>(),
}));

vi.mock('pg', () => ({
  default: {
    Pool: vi.fn(function () {
      return { query, end };
    }),
  },
}));

const url = 'postgres://prism_gateway@localhost/prism';

beforeEach(() => {
  vi.clearAllMocks();
  query.mockResolvedValue({
    rows: [
      {
        ready: true,
        migrations_ready: true,
        provider_grants_ready: true,
        external_grants_ready: true,
      },
    ],
  });
  end.mockResolvedValue(undefined);
});

it('REQ-597: sets client deadlines for connecting and executing the startup query', async () => {
  await createPrismPool(url);
  expect(pg.Pool).toHaveBeenCalledWith(
    expect.objectContaining({
      connectionString: url,
      max: PRISM_POOL_MAX,
      connectionTimeoutMillis: 2_000,
      query_timeout: 6_000,
    }),
  );
});

it('REQ-597: closes the pool and fails startup if the database check times out', async () => {
  const error = new Error('Query read timeout');
  query.mockRejectedValueOnce(error);
  await expect(createPrismPool(url)).rejects.toBe(error);
  expect(end).toHaveBeenCalledOnce();
});

it('REQ-411, REQ-570: fails startup before serving against a database missing the workspace or replay log migrations', async () => {
  query.mockResolvedValueOnce({
    rows: [
      {
        ready: true,
        migrations_ready: false,
        provider_grants_ready: true,
        external_grants_ready: true,
      },
    ],
  });
  await expect(createPrismPool(url)).rejects.toThrow(
    /0013.*0014.*0017.*0020_request_replayed.*0021_replay_route_version.*0023_semantic_cache.*0024_route_requirements/,
  );
  expect(end).toHaveBeenCalledOnce();
});

it('REQ-411: fails startup if the enabled feature lacks provider table grants', async () => {
  query.mockResolvedValueOnce({
    rows: [
      {
        ready: true,
        migrations_ready: true,
        provider_grants_ready: false,
        external_grants_ready: true,
      },
    ],
  });
  await expect(createPrismPool(url, true)).rejects.toThrow(/provider.*grants/i);
  expect(query).toHaveBeenCalledWith(expect.any(String), [PRISM_POOL_MAX, true, false]);
  expect(end).toHaveBeenCalledOnce();
});

it('REQ-423: fails startup if external keys are on without their key grants', async () => {
  query.mockResolvedValueOnce({
    rows: [
      {
        ready: true,
        migrations_ready: true,
        provider_grants_ready: true,
        external_grants_ready: false,
      },
    ],
  });
  await expect(createPrismPool(url, true, true)).rejects.toThrow(/0022_external_keys/);
  expect(query).toHaveBeenCalledWith(expect.any(String), [PRISM_POOL_MAX, true, true]);
  expect(end).toHaveBeenCalledOnce();
});
