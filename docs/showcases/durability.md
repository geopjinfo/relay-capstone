<!-- doc: vetted 2026-12-08 -->
# Durability segment: faults, recovery and scale

This is the script and shot list for the 60 s G14 segment at the end of the demo video (REQ-595). It shows three things: the fault suite breaking Postgres while runs are in flight, a failed run recovered without repeating its send, and what one host sustains. Every number on screen comes from a measured entry in [EXPERIMENTS.md](../../EXPERIMENTS.md). `test/unit/tooling/durability-segment.test.ts` checks each figure below against the entry it cites.

The design behind it is in [ADR-0007](../adr/0007-runtime-ports.md) (ports and adapters), [ADR-0008](../adr/0008-queue-and-scaling.md) (the queue) and [ADR-0009](../adr/0009-failed-run-recovery.md) (recovery).

## Figures

| Id | Figure | Source |
|---|---|---|
| faults | 8/8 runs finished in every fault scenario, 0 duplicates | E-018 |
| fault-recovery | Postgres restart recovered in 6.2 s and a dropped PgBouncer connection in 5.1 s, down from 20.1 s and 18.7 s | E-019 |
| ignored-key | 10 repeats from 10 kills against a receiver that ignores the key, 0 from 10 against one that keeps it | E-025 |
| scale-peak | 81.1 runs/s peak on Postgres and 85.1 on Redis, 10 workers, one 4 vCPU host | E-024 |
| scale-duplicates | about 45,000 sends across every arm, none sent twice | E-024 |

## Script

| Time | Beat | On screen | Voice |
|---|---|---|---|
| 0:00-0:15 | Faults | `pnpm chaos:faults` summary: one line per scenario, all passing | "We restart Postgres, cut its connections, partition it, fill its disk and skew the worker clock while sends are in flight. Every run finishes, 8 of 8 in each scenario, and nothing is sent twice. A restart costs about 6 seconds." |
| 0:15-0:35 | Recovery | Try page: start "Refund with no double charge", press Email outage, approve; the run fails; Recover shows the refund carried and the email to run again; the child succeeds; the counters show one refund | "Email is down, so the run fails after the refund went through. Recover starts a new run that keeps the refund and only sends the email. One refund, one email." |
| 0:35-0:50 | Scale | the E-024 table, the 10-worker rows highlighted | "One 4 vCPU host peaks at about 81 runs a second on Postgres alone, and Redis adds nothing there. About 45,000 sends, none twice." |
| 0:50-1:00 | Proof | the proof page, scrolled to the durability claims | "Every claim links to the test or run that backs it." |

## Shot list

1. Faults: run `docker compose build`, then `pnpm chaos:faults --out faults.json` (RUNBOOK "Fault drills"). Record the final summary only; the run takes about 5 minutes.
2. Recovery: bring up the demo overlay (RUNBOOK "The demo as a hosted trial") with `RELAY_RECOVERY` on, open `/console/#/try`, and follow the recovery steps under "Chaos controls". Record the Try page from the start to the child's success.
3. Scale: use the E-024 table as a still. Don't re-run `pnpm bench:scale` for the video; it takes 25 to 40 minutes per pass and its numbers belong to the recorded commit.
4. Proof: open the proof page from the landing page's trust section.

## Caveats to keep on screen or in the voice

- The fault suite and the scale numbers come from one shared 4 vCPU cloud host, not a production cluster.
- The 6.2 s restart figure needs PgBouncer's `server_login_retry` at 1 s (RUNBOOK "Postgres failover and PgBouncer"). With its 15 s default a restart still recovers, in about 18 s.
- 81 runs/s is a peak. The sustained rate at 10 workers was 50 runs/s, because the host ran out of CPU.
- The ignored-key figure is the cost of a receiver that ignores `Idempotency-Key`: one repeat for each crash between the send and its checkpoint. Relay's step key prevents repeats only at a service that honours it.

## Recorded take

Recorded on 2026-12-08 from main at eef90bb9 on a 4 vCPU cloud container (D-1911). The cut runs 61.8 s at 1920x1080 with a title card before each beat; the video and its raw parts are kept with the project files, not in the repo.

- Faults: `pnpm chaos:faults` passed all 8 scenarios, 8 of 8 runs each and 0 duplicates, in 238 s. The Postgres restart recovered in 5.7 s. The clip replays the run's own output lines, sped up and labelled as such.
- Recovery: the demo overlay's Try page, "Refund with no double charge" on the "Refund approved" sample. The email step failed with its connection refused after the refund succeeded; once email was back, Recover carried 5 steps and ran only `email_customer`, and the child run succeeded. The counters read 0 side effects carried out twice.
- Scale and proof: the E-024 table as a still, then the landing page's "Every run finishes" proof link opening the proof page.
