import type { JSX } from 'react';
import type {
  HealthCheckName,
  HealthInstance,
  HealthStatus,
  HealthTelemetry,
  SystemHealth,
} from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { useSystemHealth } from '../hooks/use-system-health.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Panel } from '../components/panel.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';

const RUNBOOK = 'https://github.com/geopjinfo/relay-capstone/blob/main/docs/RUNBOOK.md';

const CHECKS: Readonly<Record<HealthCheckName, { label: string; fix: string }>> = {
  clock: { label: 'Clock', fix: 'system-health-production' },
  leases: { label: 'Leases', fix: 'lease-churn-reclaim-storm' },
  queue: { label: 'Queue', fix: 'queue-backlog' },
  retention: { label: 'Retention', fix: 'run-retention' },
  migrations: { label: 'Migrations', fix: 'system-health-production' },
  workers: { label: 'Workers', fix: 'rolling-out-a-feature-the-worker-must-support' },
  backup: { label: 'Backup', fix: 'backup-and-restore' },
};

const STATUS: Readonly<Record<HealthStatus, { label: string; tone: string }>> = {
  ok: { label: 'OK', tone: 'text-success-text' },
  warn: { label: 'Warning', tone: 'text-warning-text' },
  fail: { label: 'Failing', tone: 'text-danger-text' },
  off: { label: 'Off', tone: 'text-fg-muted' },
};

const KEK: Readonly<Record<HealthInstance['secrets_kek'], string>> = {
  env: 'From RELAY_SECRETS_KEK',
  file: 'From RELAY_SECRETS_KEK_FILE',
  off: 'Off: the secrets store is not on (RELAY_SECRETS)',
};

const CARD = 'rounded-control border border-border bg-surface p-3';

/** Seconds as the two largest units: "3 d 4 h", "5 h 12 min", "42 s". */
export function formatUptime(seconds: number): string {
  const units: [number, string][] = [
    [Math.floor(seconds / 86_400), 'd'],
    [Math.floor(seconds / 3_600) % 24, 'h'],
    [Math.floor(seconds / 60) % 60, 'min'],
    [seconds % 60, 's'],
  ];
  const first = units.findIndex(([n]) => n > 0);
  if (first === -1) return '0 s';
  return units
    .slice(first, first + 2)
    .filter(([n]) => n > 0)
    .map(([n, unit]) => `${String(n)} ${unit}`)
    .join(' ');
}

interface WorkerRow {
  owner: string;
  version: string | null;
  features: string[] | null;
}

/** The workers check's rows, read defensively: `details` is typed only as a record. */
export function workerRows(health: SystemHealth): WorkerRow[] {
  const raw = health.checks.find((c) => c.name === 'workers')?.details['workers'];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((w: unknown): WorkerRow[] => {
    if (typeof w !== 'object' || w === null) return [];
    const owner: unknown = Reflect.get(w, 'owner');
    const version: unknown = Reflect.get(w, 'version');
    const features: unknown = Reflect.get(w, 'features');
    if (typeof owner !== 'string') return [];
    return [
      {
        owner,
        version: typeof version === 'string' ? version : null,
        features: Array.isArray(features)
          ? features.filter((f): f is string => typeof f === 'string')
          : null,
      },
    ];
  });
}

/** Read defensively: an api before REQ-433 part two has no backup check, and details are loose. */
export function lastBackup(
  health: SystemHealth,
): { kind: string; finishedAt: string; bytes: number | null } | null {
  const details = health.checks.find((c) => c.name === 'backup')?.details;
  const at = details?.['finished_at'];
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return null;
  const raw = details?.['kind'];
  // A kind this console doesn't know is shown as sent, like an unknown check.
  const kind =
    raw === 'pitr_base'
      ? 'PITR base backup'
      : raw === 'dump'
        ? 'Dump'
        : typeof raw === 'string'
          ? raw
          : 'Backup';
  const bytes = details?.['bytes'];
  return { kind, finishedAt: at, bytes: typeof bytes === 'number' ? bytes : null };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${String(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i] ?? 'TB'}`;
}

const PRESET: Readonly<Record<string, string>> = {
  datadog: 'Datadog',
  grafana: 'Grafana Cloud',
  honeycomb: 'Honeycomb',
};

/** This api process's view (REQ-474); a worker set up differently says so in its own logs. */
function tracesText(telemetry: HealthTelemetry): string {
  if (!telemetry.tracing) return 'Off (OTEL_ENABLED)';
  const preset = telemetry.otlp_preset;
  return preset === null
    ? 'On, to OTEL_EXPORTER_OTLP_ENDPOINT'
    : `On, to ${PRESET[preset] ?? preset} (RELAY_OTLP_PRESET)`;
}

function errorsText(telemetry: HealthTelemetry): string {
  return telemetry.error_reporting
    ? `On, to Sentry as ${telemetry.error_environment ?? 'unnamed'}.`
    : 'Off (SENTRY_DSN).';
}

function Instance({
  instance,
  backup,
}: {
  instance: HealthInstance | undefined;
  backup: ReturnType<typeof lastBackup>;
}): JSX.Element {
  return (
    <dl className={`m-0 grid gap-2 sm:grid-cols-2 ${CARD}`}>
      <div>
        <dt className="label-caps text-fg-subtle">Version</dt>
        <dd className="m-0 font-mono">
          {instance === undefined ? 'Unknown' : (instance.version ?? 'Not set (RELAY_VERSION)')}
        </dd>
      </div>
      <div>
        <dt className="label-caps text-fg-subtle">Profile</dt>
        <dd className="m-0">{instance?.profile ?? 'Unknown'}</dd>
      </div>
      <div>
        <dt className="label-caps text-fg-subtle">Up for</dt>
        <dd className="m-0">
          {instance === undefined ? (
            'Unknown'
          ) : (
            <>
              {formatUptime(instance.uptime_seconds)}, since <Time value={instance.started_at} />
            </>
          )}
        </dd>
      </div>
      <div>
        <dt className="label-caps text-fg-subtle">Secrets key</dt>
        <dd className="m-0">{instance === undefined ? 'Unknown' : KEK[instance.secrets_kek]}</dd>
        {instance !== undefined && instance.previous_keks > 0 && (
          <dd className="m-0 text-sm text-fg-muted">
            {instance.previous_keks === 1
              ? '1 older key is'
              : `${String(instance.previous_keks)} older keys are`}{' '}
            still accepted. Once secrets-rewrap has run, remove RELAY_SECRETS_KEK_PREVIOUS.{' '}
            <a href={`${RUNBOOK}#secrets-store`} target="_blank" rel="noreferrer">
              Rotating the key
            </a>
          </dd>
        )}
      </div>
      {/* An api from before REQ-474 doesn't say, so the rows are left out rather than guessed. */}
      {instance?.telemetry !== undefined && (
        <>
          <div>
            <dt className="label-caps text-fg-subtle">Traces</dt>
            <dd className="m-0">{tracesText(instance.telemetry)}</dd>
          </div>
          <div>
            <dt className="label-caps text-fg-subtle">Error reports</dt>
            <dd className="m-0">
              {errorsText(instance.telemetry)}{' '}
              <a href={`${RUNBOOK}#error-reporting`} target="_blank" rel="noreferrer">
                Error reporting
              </a>
            </dd>
          </div>
        </>
      )}
      <div className="sm:col-span-2">
        <dt className="label-caps text-fg-subtle">Last backup</dt>
        <dd className="m-0">
          {backup === null ? (
            <>Not recorded: Relay doesn&apos;t see backups taken outside it. </>
          ) : (
            <>
              {backup.kind}, <Time value={backup.finishedAt} />
              {backup.bytes !== null && `, ${formatBytes(backup.bytes)}`}.{' '}
            </>
          )}
          <a href={`${RUNBOOK}#backup-and-restore`} target="_blank" rel="noreferrer">
            Backup and restore
          </a>
        </dd>
      </div>
    </dl>
  );
}

function Report({ health }: { health: SystemHealth }): JSX.Element {
  const top = Object.hasOwn(STATUS, health.status)
    ? STATUS[health.status]
    : { label: health.status, tone: 'text-fg' };
  const workers = workerRows(health);
  return (
    <>
      <p role="status" className="m-0">
        Overall: <span className={`font-semibold ${top.tone}`}>{top.label}</span>, checked{' '}
        <Time value={health.checked_at} />.
      </p>
      <Instance instance={health.instance} backup={lastBackup(health)} />
      <ul
        className="m-0 list-none divide-y divide-border border-y border-border p-0"
        aria-label="Checks"
      >
        {health.checks.map((check) => {
          // An api newer than this console may name a check or status it doesn't know: show it as sent.
          const meta: { label: string; fix: string | null } = Object.hasOwn(CHECKS, check.name)
            ? CHECKS[check.name]
            : { label: check.name, fix: null };
          const status = Object.hasOwn(STATUS, check.status)
            ? STATUS[check.status]
            : { label: check.status, tone: 'text-fg' };
          return (
            <li
              key={check.name}
              className="grid gap-1 py-2.5 sm:grid-cols-[18rem_minmax(0,1fr)] sm:items-baseline sm:gap-3"
            >
              <p className="m-0 flex flex-wrap items-baseline gap-x-3">
                <span className="font-semibold">{meta.label}</span>{' '}
                <span className={`text-sm ${status.tone}`}>{status.label}</span>
              </p>
              <p className="m-0 text-sm text-fg-muted">{check.summary}</p>
              {(check.status === 'warn' || check.status === 'fail') && meta.fix !== null && (
                <a
                  href={`${RUNBOOK}#${meta.fix}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-sm sm:col-start-2"
                >
                  How to fix {meta.label.toLowerCase()}
                </a>
              )}
            </li>
          );
        })}
      </ul>
      {workers.length > 0 && (
        <table role="table">
          <caption className="pb-1 text-left label-caps text-fg-subtle">Live workers</caption>
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader" scope="col">
                Worker
              </th>
              <th role="columnheader" scope="col">
                Version
              </th>
              <th role="columnheader" scope="col">
                Features
              </th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {workers.map((w) => (
              <tr role="row" key={w.owner}>
                <td role="cell" className="font-mono text-xs">
                  {w.owner}
                </td>
                <td role="cell" className="font-mono text-xs">
                  {w.version ?? 'Never announced'}
                </td>
                <td role="cell" className="font-mono text-xs">
                  {w.features === null || w.features.length === 0 ? 'none' : w.features.join(', ')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/**
 * The System section's health report (REQ-433) over `GET /ops/health` (REQ-375). Read once per
 * visit and on Check again, never polled: each read counts the queue and leases in the database.
 */
export function SystemHealthPanel(): JSX.Element {
  const health = useSystemHealth();
  const forbidden = health.error instanceof ApiError && health.error.status === 403;
  return (
    <Panel
      titleId="system-health-title"
      title="Health"
      actions={
        <Button
          variant="secondary"
          disabled={health.isFetching}
          onClick={() => void health.refetch()}
        >
          {health.isFetching ? 'Checking...' : 'Check again'}
        </Button>
      }
    >
      {health.isPending && <Loading />}
      {forbidden ? (
        <p className="m-0">Only admins and owners can see system health.</p>
      ) : (
        health.error !== null && <ErrorBanner error={health.error} />
      )}
      {health.data !== undefined && <Report health={health.data} />}
    </Panel>
  );
}
