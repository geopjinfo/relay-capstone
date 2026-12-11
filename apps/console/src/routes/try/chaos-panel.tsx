import { useId, type JSX } from 'react';
import { useChangeFlash } from '../../motion/use-change-flash.js';
import { ApiError, type ApiClient } from '../../api/api-fetch.js';
import type { ChaosStats } from '../../api/demo-endpoints.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Panel } from '../../components/panel.js';
import { useEmailOutage, useKillWorker } from './use-trial.js';

type Counter = 'kills' | 'executed' | 'replayed' | 'duplicates';
type WorkerTile = { readonly id: string; readonly runs: number; readonly killed: boolean };

const COUNTERS: readonly { key: Counter; label: string }[] = [
  { key: 'kills', label: 'Workers killed' },
  { key: 'executed', label: 'Side effects carried out' },
  { key: 'replayed', label: 'Repeats answered from the record' },
  { key: 'duplicates', label: 'Side effects carried out twice' },
];

const workerLabel = (id: string): string => `Worker ${id.slice(0, 6)}`;
const runsHeld = (runs: number): string => `${String(runs)} ${runs === 1 ? 'run' : 'runs'} held`;

function WorkerTiles(props: { stats: ChaosStats }): JSX.Element | null {
  const workers = props.stats.workers;
  if (workers === undefined) return null;
  const last = props.stats.last_kill ?? null;
  const killedMissing =
    last === null || workers.some((w) => w.id === last.worker)
      ? []
      : [{ id: last.worker, runs: 0, killed: true }];
  const tiles: WorkerTile[] = [
    ...killedMissing,
    ...workers.map((w) => ({ ...w, killed: last?.worker === w.id })),
  ];
  const taker = last?.taken_over_by ?? null;
  return (
    <div className="flex flex-col gap-2">
      <ul
        aria-label="Workers"
        className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2 p-0"
      >
        {tiles.map((w) => {
          const good = taker === w.id;
          const tone = good ? 'good' : w.killed ? 'bad' : undefined;
          return (
            <li
              key={w.id}
              data-tone={tone}
              className={`rounded-control border p-2 ${TONE[tone ?? 'plain']} ${good ? 'takeover-mark' : ''}`}
            >
              <span className="block font-medium">{workerLabel(w.id)}</span>
              <span>
                {/* Said in words whenever killed, a restarted worker holding runs included. */}
                {w.killed
                  ? w.runs === 0
                    ? 'Killed'
                    : `Killed, now ${runsHeld(w.runs)}`
                  : runsHeld(w.runs)}
              </span>
            </li>
          );
        })}
      </ul>
      {last !== null && taker !== null && (
        <p>
          {workerLabel(last.worker)} <span aria-hidden="true">→</span>{' '}
          {workerLabel(taker).toLowerCase()} took your run over
        </p>
      )}
    </div>
  );
}

/**
 * The chaos demo's counters and what they mean (REQ-490 part two). They count every visitor's
 * runs, read from the mock services' own record of what they did.
 */
export function ChaosCounters(props: { stats: ChaosStats }): JSX.Element {
  const headingId = useId();
  // A deployment with no kill switch shows what the mock services did, without the crash test.
  if (props.stats.kill_available === false)
    return (
      <Panel titleId={headingId} title="What the mock services did">
        <p className="m-0 text-sm text-fg-muted">
          Relay sends each side effect with a key made of the run and the step. A repeat of the same
          call, after a retry or a recovery, is answered from the mock services&apos; record instead
          of acting twice.
        </p>
        <CounterTiles stats={props.stats} counters={COUNTERS.filter((c) => c.key !== 'kills')} />
        <p className="m-0 text-sm">
          Side effects carried out twice should stay at 0, for every visitor.
        </p>
      </Panel>
    );
  return (
    <Panel titleId={headingId} title="Crash test">
      <p className="m-0 text-sm text-fg-muted">
        Start Slow order fulfillment, then press Kill worker while it sends an email or creates the
        shipment. Relay sends each of those with a key made of the run and the step. When a worker
        dies mid-call, the other worker takes the run over about 10 seconds later and sends the same
        call again with the same key, and the mock services answer from their record instead of
        acting twice.
      </p>
      <CounterTiles stats={props.stats} counters={COUNTERS} />
      <WorkerTiles stats={props.stats} />
      <p className="m-0 text-sm">
        Side effects carried out twice should stay at 0, for every visitor, however many kills.
      </p>
    </Panel>
  );
}

const TONE = {
  good: 'border-success-solid bg-success-subtle',
  bad: 'border-danger-solid bg-danger-subtle',
  plain: 'border-border bg-surface',
} as const;

/**
 * The counters as KPI tiles (D-2387). A tile whose number moves flashes once, so a kill and the
 * repeat it causes are seen as they land; the duplicates tile carries its verdict in its tone
 * and its words, never the tone alone.
 */
function CounterTiles(props: {
  stats: ChaosStats;
  counters: readonly { key: Counter; label: string }[];
}): JSX.Element {
  return (
    <dl className="m-0 grid grid-cols-2 gap-2">
      {props.counters.map((c) => (
        <CounterTile
          key={c.key}
          label={c.label}
          value={props.stats[c.key]}
          verdict={c.key === 'duplicates'}
        />
      ))}
    </dl>
  );
}

function CounterTile(props: { label: string; value: number; verdict: boolean }): JSX.Element {
  const { ref } = useChangeFlash<HTMLDivElement>(String(props.value));
  const tone = !props.verdict ? 'plain' : props.value === 0 ? 'good' : 'bad';
  return (
    <div
      ref={ref}
      data-tone={tone}
      className={`grid grid-rows-[auto_1fr] gap-1 rounded-control border px-3 py-2 ${TONE[tone]}`}
    >
      <dt className="label-caps text-fg-muted">{props.label}</dt>
      <dd className="m-0 self-end font-mono text-2xl tabular-nums">{props.value}</dd>
    </div>
  );
}

/** A visitor's words for each refusal, so the page explains what happened instead of a code. */
function refusal(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  switch (error.code) {
    case 'not_leased':
      return 'No worker is holding this run right now: it is between steps or waiting out a delay. Press Kill worker while a step is running, such as an email or the shipment.';
    case 'too_soon': {
      // The client caps Retry-After at 10 s, so a capped value only says "10 s or more".
      const ms = error.retryAfterMs;
      const when =
        ms !== null && ms < 10_000
          ? `in ${String(Math.ceil(ms / 1000))} seconds`
          : 'within 30 seconds';
      return `Someone killed a worker less than 30 seconds ago. Try again ${when}.`;
    }
    case 'rate_limited':
      return 'Too many requests from your address. Wait a minute and try again.';
    case 'worker_not_killable':
      return 'The worker holding this run cannot be killed from the demo.';
    case null:
    default:
      return null;
  }
}

/** Kill the worker holding this run (REQ-490 part two); only while the run is running. */
export function KillWorker(props: {
  client: ApiClient;
  runId: string;
  running: boolean;
}): JSX.Element {
  const kill = useKillWorker(props.client, props.runId);
  const refused = refusal(kill.error);
  const noteId = useId();
  return (
    <div className="flex flex-col gap-2">
      <div>
        {/* aria-disabled while a press is in flight, so focus stays on the button. */}
        <Button
          variant="destructive"
          disabled={!props.running}
          aria-disabled={kill.isPending}
          aria-describedby={props.running ? undefined : noteId}
          onClick={() => {
            if (!kill.isPending) kill.mutate();
          }}
        >
          {kill.isPending ? 'Killing…' : 'Kill worker'}
        </Button>
      </div>
      {!props.running && <p id={noteId}>You can kill a worker only while the run is running.</p>}
      <p aria-live="polite">
        {kill.isSuccess
          ? 'Worker killed. Another worker takes this run over in about 10 seconds and repeats the step with the same key.'
          : (refused ?? '')}
      </p>
      {kill.isError && refused === null && <ErrorBanner error={kill.error} />}
    </div>
  );
}

const clock = (iso: string): string =>
  new Date(iso).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

/**
 * Take the demo's email provider down for 45 s (REQ-585): an email step then fails before
 * anything is sent, and its run can be recovered once email is back. It is down for every
 * visitor, and can be pressed once a minute across all of them.
 */
export function EmailOutage(props: { client: ApiClient; downUntil: string | null }): JSX.Element {
  const outage = useEmailOutage(props.client);
  const headingId = useId();
  // The controller clears it once email answers again, so null is the only sign it is back.
  const down = props.downUntil !== null;
  const tooSoon =
    outage.error instanceof ApiError && outage.error.code === 'too_soon'
      ? 'Email went down less than a minute ago. Try again in a minute.'
      : null;
  return (
    <Panel titleId={headingId} title="Email outage">
      <p className="m-0 text-sm text-fg-muted">
        Take email down, then start a run that emails a customer. The email step fails, almost
        always without sending anything, while the steps before it, a refund say, still go through.
        Once email is back, recover the run: what already succeeded is carried, not sent again, and
        the email goes out once.
      </p>
      <div>
        <Button
          variant="secondary"
          disabled={down}
          aria-disabled={outage.isPending}
          onClick={() => {
            if (!outage.isPending) outage.mutate();
          }}
        >
          {outage.isPending ? 'Taking email down…' : 'Take email down for 45 seconds'}
        </Button>
      </div>
      <p aria-live="polite">
        {down && props.downUntil !== null
          ? `Email is down for everyone until ${clock(props.downUntil)}.`
          : (tooSoon ?? '')}
      </p>
      {outage.isError && tooSoon === null && <ErrorBanner error={outage.error} />}
    </Panel>
  );
}
