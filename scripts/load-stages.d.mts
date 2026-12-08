export interface Latency {
  readonly n: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
}
export interface StageResponse {
  readonly status: number | string;
  readonly json?:
    | {
        readonly run_id?: string;
        readonly id?: string;
        readonly error?: string | { readonly code?: string };
      }
    | undefined;
  readonly ms: number;
}
export interface Stage {
  readonly rate: number;
  readonly from: number;
  readonly to: number;
  readonly responses: readonly StageResponse[];
}
export interface Trace {
  readonly run_id: string;
  readonly created_at: string;
  readonly started_at?: string | null;
  readonly finished_at?: string | null;
}
export interface StageRow {
  readonly offered_rps: number;
  readonly responses_by_status: Record<string, number>;
  // Absent from outputs written before D-1842.
  readonly refusals_by_code?: Record<string, number>;
  readonly admitted_rps: number;
  readonly completed_rps: number;
  readonly unsettled: number;
  readonly kept_up: boolean;
  readonly trigger_latency_ms: Latency;
  readonly schedule_to_start_ms: Latency;
}
export declare const ACCEPTED: ReadonlySet<number>;
export declare function runIdOf(r: StageResponse): string | undefined;
export declare function refusalCode(r: StageResponse): string;
export declare function refusalsByCode(responses: readonly StageResponse[]): Record<string, number>;
export declare function pct(sorted: readonly number[], p: number): number | null;
export declare function latency(samples: readonly number[]): Latency;
export declare function countBy<T>(
  items: readonly T[],
  key: (item: T) => string,
): Record<string, number>;
export declare function parseStages(text: string): number[] | null;
export declare function stageReport(
  stages: readonly Stage[],
  traces: readonly Trace[],
): { stages: StageRow[]; peak_completed_rps: number | null; sustained_rps: number | null };
