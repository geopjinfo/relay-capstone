// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import { focusManager, onlineManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import type { SystemHealth } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { formatUptime, lastBackup, workerRows } from '../../src/routes/system-health.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const SYSTEM = '#/settings/admin/system';
const RUNBOOK = 'https://github.com/geopjinfo/relay-capstone/blob/main/docs/RUNBOOK.md';

const report = (over: Partial<SystemHealth> = {}): SystemHealth => ({
  status: 'warn',
  checked_at: '2026-12-05T12:00:00.000Z',
  checks: [
    { name: 'clock', status: 'ok', summary: 'Clocks agree within 3 ms', details: { skew_ms: 3 } },
    {
      name: 'leases',
      status: 'ok',
      summary: '2 jobs leased, 0 expired, 1 reclaimed and still live',
      details: { leased: 2, expired: 0, oldest_expired_seconds: null, reclaimed: 1 },
    },
    {
      name: 'queue',
      status: 'fail',
      summary: '4 jobs due and no live worker to run them',
      details: { due: 4, live_workers: 0 },
    },
    {
      name: 'retention',
      status: 'off',
      summary: 'Run retention is off (RELAY_RETENTION)',
      details: {},
    },
    {
      name: 'migrations',
      status: 'ok',
      summary: 'All 54 migrations applied',
      details: { applied: 54, pending: [], unknown: [] },
    },
    {
      name: 'workers',
      status: 'warn',
      summary: '2 live workers; versions differ',
      details: {
        live: 2,
        workers: [
          { owner: 'worker-a', version: 'claim-features/2', features: ['secret_refs', 'code'] },
          { owner: 'worker-b', version: null, features: null },
          { owner: 42, version: 'x' },
        ],
      },
    },
  ],
  instance: {
    version: 'v2.1.0',
    profile: 'production',
    started_at: '2026-12-04T08:00:00.000Z',
    uptime_seconds: 100_800,
    secrets_kek: 'file',
    previous_keks: 1,
  },
  ...over,
});

const health = (body: SystemHealth = report()) => ({
  'GET /ops/health': () => json(200, body),
});
/** The top status line, whose text spans a badge. */
const overall = (re: RegExp) => (_: string, el: Element | null) =>
  el?.tagName === 'P' && re.test(el.textContent);
const healthCalls = (calls: { path: string }[]) =>
  calls.filter((c) => c.path === '/ops/health').length;

describe('REQ-433: System health in Admin > System', () => {
  it('REQ-433: an admin sees the top status, the instance facts and every check', async () => {
    renderSignedIn({ hash: SYSTEM, routes: health() });
    const panel = within(await screen.findByRole('region', { name: 'Health' }));
    expect(await panel.findByText(overall(/^Overall: Warning, checked/))).toBeInTheDocument();
    expect(panel.getByText('v2.1.0')).toBeInTheDocument();
    expect(panel.getByText('production')).toBeInTheDocument();
    expect(panel.getByText(/^1 d 4 h, since/)).toBeInTheDocument();
    expect(panel.getByText('From RELAY_SECRETS_KEK_FILE')).toBeInTheDocument();
    expect(panel.getByText(/1 older key is still accepted/)).toHaveTextContent(
      'Once secrets-rewrap has run, remove RELAY_SECRETS_KEK_PREVIOUS.',
    );
    expect(panel.getByRole('link', { name: 'Rotating the key' })).toHaveAttribute(
      'href',
      `${RUNBOOK}#secrets-store`,
    );
    expect(panel.getByText(/Not recorded: Relay doesn't see backups/)).toBeInTheDocument();
    const checks = within(panel.getByRole('list', { name: 'Checks' })).getAllByRole('listitem');
    expect(checks.map((c) => c.firstElementChild?.textContent)).toEqual([
      'Clock OK',
      'Leases OK',
      'Queue Failing',
      'Retention Off',
      'Migrations OK',
      'Workers Warning',
    ]);
    expect(checks[1]).toHaveTextContent('1 reclaimed and still live');
    expect(checks[2]).toHaveTextContent('4 jobs due and no live worker to run them');
  });

  it('REQ-474: the panel says where traces and error reports go, or that they are off', async () => {
    const base = report();
    if (base.instance === undefined) throw new Error('fixture has an instance');
    renderSignedIn({
      hash: SYSTEM,
      routes: health(
        report({
          instance: {
            ...base.instance,
            telemetry: {
              tracing: true,
              otlp_preset: 'grafana',
              error_reporting: false,
              error_environment: null,
            },
          },
        }),
      ),
    });
    const panel = within(await screen.findByRole('region', { name: 'Health' }));
    expect(await panel.findByText('On, to Grafana Cloud (RELAY_OTLP_PRESET)')).toBeInTheDocument();
    expect(panel.getByText(/^Off \(SENTRY_DSN\)\./)).toBeInTheDocument();
    expect(panel.getByRole('link', { name: 'Error reporting' })).toHaveAttribute(
      'href',
      `${RUNBOOK}#error-reporting`,
    );
  });

  it('REQ-474: Sentry on names its environment, and an api from before part three shows neither row', async () => {
    const base = report();
    if (base.instance === undefined) throw new Error('fixture has an instance');
    const { unmount } = renderSignedIn({
      hash: SYSTEM,
      routes: health(
        report({
          instance: {
            ...base.instance,
            telemetry: {
              tracing: false,
              otlp_preset: null,
              error_reporting: true,
              error_environment: 'production',
            },
          },
        }),
      ),
    });
    const panel = within(await screen.findByRole('region', { name: 'Health' }));
    expect(await panel.findByText(/^On, to Sentry as production\./)).toBeInTheDocument();
    expect(panel.getByText('Off (OTEL_ENABLED)')).toBeInTheDocument();
    unmount();
    // The fixture's instance has no telemetry, as an api from before part three answers.
    renderSignedIn({ hash: SYSTEM, routes: health(report()) });
    const old = within(await screen.findByRole('region', { name: 'Health' }));
    expect(await old.findByText(overall(/^Overall:/))).toBeInTheDocument();
    expect(old.queryByText('Traces')).toBeNull();
    expect(old.queryByText('Error reports')).toBeNull();
  });

  it('REQ-433: only a warning or failure links to its fix in the runbook', async () => {
    renderSignedIn({ hash: SYSTEM, routes: health() });
    const panel = within(await screen.findByRole('region', { name: 'Health' }));
    expect(await panel.findByText(overall(/^Overall: Warning/))).toBeInTheDocument();
    const fixes = panel
      .getAllByRole('link', { name: /^How to fix/ })
      .map((a) => [a.textContent, a.getAttribute('href')]);
    expect(fixes).toEqual([
      ['How to fix queue', `${RUNBOOK}#queue-backlog`],
      ['How to fix workers', `${RUNBOOK}#rolling-out-a-feature-the-worker-must-support`],
    ]);
    expect(panel.getByRole('link', { name: 'Backup and restore' })).toHaveAttribute(
      'href',
      `${RUNBOOK}#backup-and-restore`,
    );
  });

  it('REQ-433: live workers are listed with their versions and features', async () => {
    renderSignedIn({ hash: SYSTEM, routes: health() });
    const table = await screen.findByRole('table', { name: 'Live workers' });
    const rows = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) =>
        within(r)
          .getAllByRole('cell')
          .map((c) => c.textContent),
      );
    expect(rows).toEqual([
      ['worker-a', 'claim-features/2', 'secret_refs, code'],
      ['worker-b', 'Never announced', 'none'],
    ]);
  });

  it('REQ-433: an api from before REQ-433 still shows its checks, with the instance unknown', async () => {
    const older = report({ status: 'ok' });
    delete older.instance;
    renderSignedIn({ hash: SYSTEM, routes: health(older) });
    const panel = within(await screen.findByRole('region', { name: 'Health' }));
    expect(await panel.findByText(overall(/^Overall: OK/))).toBeInTheDocument();
    expect(panel.getAllByText('Unknown')).toHaveLength(4);
  });

  it('REQ-433: Check again reads the route once more; it is never polled', async () => {
    const user = userEvent.setup();
    let n = 0;
    const { calls } = renderSignedIn({
      hash: SYSTEM,
      routes: {
        'GET /ops/health': () => {
          n += 1;
          return json(200, n === 1 ? report() : report({ status: 'ok' }));
        },
      },
    });
    const panel = within(await screen.findByRole('region', { name: 'Health' }));
    expect(await panel.findByText(overall(/^Overall: Warning/))).toBeInTheDocument();
    await user.click(panel.getByRole('button', { name: 'Check again' }));
    await waitFor(() => {
      expect(panel.getByText(overall(/^Overall: OK/))).toBeInTheDocument();
    });
    expect(healthCalls(calls)).toBe(2);
    // Focus and reconnect don't read it again.
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(healthCalls(calls)).toBe(2);
    focusManager.setFocused(undefined);
  });

  it('REQ-433: the newest recorded backup shows in the instance facts, and a stale one links its fix', async () => {
    const body = report();
    renderSignedIn({
      hash: SYSTEM,
      routes: health({
        ...body,
        checks: [
          ...body.checks,
          {
            name: 'backup',
            status: 'warn',
            summary: 'Last backup (a PITR base) 30 hours ago; take one and check the schedule',
            details: {
              kind: 'pitr_base',
              finished_at: '2026-12-04T06:00:00.000Z',
              age_hours: 30,
              bytes: 52_428_800,
            },
          },
        ],
      }),
    });
    const panel = within(await screen.findByRole('region', { name: 'Health' }));
    expect(await panel.findByText(/^PITR base backup, /)).toHaveTextContent(/50\.0 MB\./);
    expect(panel.queryByText(/Not recorded/)).not.toBeInTheDocument();
    const checks = within(panel.getByRole('list', { name: 'Checks' })).getAllByRole('listitem');
    expect(checks.at(-1)?.firstElementChild).toHaveTextContent('Backup Warning');
    expect(panel.getByRole('link', { name: 'How to fix backup' })).toHaveAttribute(
      'href',
      `${RUNBOOK}#backup-and-restore`,
    );
  });

  it('REQ-433: a backup check with no record, or odd details, reads as not recorded', () => {
    const withBackup = (details: Record<string, unknown>) =>
      lastBackup(report({ checks: [{ name: 'backup', status: 'off', summary: '', details }] }));
    expect(lastBackup(report())).toBeNull();
    expect(withBackup({ last_backup: null })).toBeNull();
    expect(withBackup({ finished_at: 'yesterday' })).toBeNull();
    expect(withBackup({ kind: 'snapshot', finished_at: '2026-12-05T01:00:00Z' })?.kind).toBe(
      'snapshot',
    );
    expect(withBackup({ kind: 'dump', finished_at: '2026-12-05T01:00:00Z', bytes: '9' })).toEqual({
      kind: 'Dump',
      finishedAt: '2026-12-05T01:00:00Z',
      bytes: null,
    });
  });

  it('REQ-433: a check or status this console does not know still shows, with no fix link', async () => {
    const body = report();
    renderSignedIn({
      hash: SYSTEM,
      routes: {
        'GET /ops/health': () =>
          json(200, {
            ...body,
            checks: [
              ...body.checks,
              { name: 'backups', status: 'stale', summary: 'Last backup 9 days ago', details: {} },
            ],
          }),
      },
    });
    const panel = within(await screen.findByRole('region', { name: 'Health' }));
    const item = await panel.findByText('Last backup 9 days ago');
    expect(item.closest('li')).toHaveTextContent('backups stale');
    expect(panel.getAllByRole('link', { name: /^How to fix/ })).toHaveLength(2);
  });

  it("REQ-433: a member who isn't an admin gets the flags and no health call", async () => {
    const { calls } = renderSignedIn({
      hash: SYSTEM,
      routes: {
        ...health(),
        'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role'),
      },
    });
    expect(
      await screen.findByText('Only admins and owners can see system health.'),
    ).toBeInTheDocument();
    expect(screen.getByText('RELAY_PROFILE')).toBeInTheDocument();
    expect(healthCalls(calls)).toBe(0);
  });

  it('REQ-433: graded shows the flags alone and calls no health route', async () => {
    const { calls } = renderSignedIn({
      hash: SYSTEM,
      routes: { ...health(), 'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }) },
    });
    expect(await screen.findByText('RELAY_PROFILE')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Health' })).not.toBeInTheDocument();
    expect(healthCalls(calls)).toBe(0);
  });

  it('REQ-433: a refused read says health is for admins', async () => {
    renderSignedIn({
      hash: SYSTEM,
      routes: { 'GET /ops/health': () => apiError(403, 'forbidden', 'Admins only') },
    });
    expect(
      await within(await screen.findByRole('region', { name: 'Health' })).findByText(
        'Only admins and owners can see system health.',
      ),
    ).toBeInTheDocument();
  });

  it('REQ-433: a 500 shows the api error', async () => {
    renderSignedIn({
      hash: SYSTEM,
      routes: { 'GET /ops/health': () => apiError(500, 'internal_error', 'Internal error') },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('internal_error');
  });

  it('REQ-433: the panel passes axe', async () => {
    renderSignedIn({ hash: SYSTEM, routes: health() });
    await screen.findByRole('table', { name: 'Live workers' });
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-433: uptime reads in its two largest units, and odd worker rows are skipped', () => {
    expect(formatUptime(0)).toBe('0 s');
    expect(formatUptime(42)).toBe('42 s');
    expect(formatUptime(3_600 * 5 + 60 * 12 + 9)).toBe('5 h 12 min');
    expect(formatUptime(86_400 * 3 + 7)).toBe('3 d');
    expect(formatUptime(86_400 + 3_600 * 4)).toBe('1 d 4 h');
    expect(workerRows(report()).map((w) => w.owner)).toEqual(['worker-a', 'worker-b']);
    expect(
      workerRows(report({ checks: [{ name: 'workers', status: 'ok', summary: '', details: {} }] })),
    ).toEqual([]);
  });
});
