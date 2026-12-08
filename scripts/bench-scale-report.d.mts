import type { StageRow } from './load-stages.mjs';

export interface NotifyLock {
  readonly samples: number;
  readonly share_with_waiters: number | null;
  readonly max_waiters: number | null;
}
export interface SseHeld {
  readonly target: number;
  readonly opened: number;
  readonly held: number;
  readonly refused: number;
  readonly run_frames: number;
}
export interface LoadSummary {
  readonly stages: readonly StageRow[];
  readonly peak_completed_rps: number | null;
  readonly sustained_rps: number | null;
  readonly runs_by_status?: Readonly<Record<string, number>>;
  readonly duplication_check?: { readonly exit_code: number | null };
}
export interface ArmRow {
  readonly adapters: 'postgres' | 'redis';
  readonly workers: number;
  readonly peak_completed_rps: number | null;
  readonly sustained_rps: number | null;
  readonly schedule_to_start_p95_ms: number | null;
  readonly runs: number;
  readonly notify_lock: NotifyLock;
  readonly cpu_busy: number | null;
  readonly sse: SseHeld;
  readonly adapter_fallbacks: number | null;
  readonly duplication_check_exit: number | null;
  readonly pass: boolean;
  readonly error?: string;
}
export declare const BENCH_DEFAULTS: {
  readonly adapters: string;
  readonly workers: string;
  readonly concurrency: string;
  readonly stagesPerWorker: string;
  readonly stageSeconds: string;
  readonly latencyMs: string;
  readonly streams: string;
  readonly sampleMs: number;
};
export declare function parseCounts(text: string): number[] | null;
export declare function parseAdapters(text: string): ('postgres' | 'redis')[] | null;
export declare const NOTIFY_WAITERS: string;
export declare function notifyLockReport(samples: readonly number[]): NotifyLock;
export declare const ADMITTED_SHARE: number;
export declare function cpuBusy(before: string | null, after: string | null): number | null;
export declare function metricValue(text: string, name: string, labels?: string): number;
export declare function armRow(arm: {
  adapters: 'postgres' | 'redis';
  workers: number;
  load: LoadSummary;
  notify: NotifyLock;
  cpu?: number | null;
  sse: SseHeld;
  fallbacks: number | null;
}): ArmRow;
export declare function failedRow(
  adapters: 'postgres' | 'redis',
  workers: number,
  reason: string,
): ArmRow;
export declare function markdownTable(rows: readonly ArmRow[]): string;
